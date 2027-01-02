package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
	"github.com/radeniance/piti-pecut/backend/internal/memory"
	"github.com/radeniance/piti-pecut/backend/internal/voice"
	"github.com/radeniance/piti-pecut/backend/internal/watcher"
)

// TextNotifier delivers plain status notifications (e.g. Telegram Bot) for async task completion.
type TextNotifier interface {
	SendText(ctx context.Context, text string) error
}

// Server wires all HTTP REST, OAuth2, Webhook, and WebSocket endpoints for PiNiance Brain.
type Server struct {
	cfg        *config.Config
	store      db.Store
	authMgr    *googleauth.Manager
	aiSvc      *ai.Service
	gmail      *watcher.GmailWatcher
	calendar   *watcher.CalendarWatcher
	notifier   TextNotifier
	engine     *escalation.Engine
	twilio     *voice.TwilioService
	hub           *Hub
	skills        *memory.SkillBook
	logger        *slog.Logger
	oauthMu       sync.Mutex
	oauthState    string
	reflectMu     sync.Mutex
	lastReflectAt time.Time
}

func NewServer(
	cfg *config.Config,
	store db.Store,
	authMgr *googleauth.Manager,
	aiSvc *ai.Service,
	gmail *watcher.GmailWatcher,
	engine *escalation.Engine,
	twilio *voice.TwilioService,
	hub *Hub,
	logger *slog.Logger,
) *Server {
	return &Server{
		cfg:     cfg,
		store:   store,
		authMgr: authMgr,
		aiSvc:   aiSvc,
		gmail:   gmail,
		engine:  engine,
		twilio:  twilio,
		hub:     hub,
		skills:  memory.NewSkillBook(""),
		logger:  logger,
	}
}

func (s *Server) AttachCalendar(cal *watcher.CalendarWatcher) {
	s.calendar = cal
}

func (s *Server) AttachNotifier(n TextNotifier) {
	s.notifier = n
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Public health & OAuth endpoints
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /auth/google/login", s.handleGoogleLogin)
	mux.HandleFunc("GET /auth/google/callback", s.handleGoogleCallback)

	// Twilio webhooks & media stream
	if s.twilio != nil {
		mux.HandleFunc("POST /webhooks/twilio/twiml", s.twilio.HandleTwiML)
		mux.HandleFunc("POST /webhooks/twilio/status", s.twilio.HandleStatusWebhook)
		mux.HandleFunc("GET /ws/twilio/media", s.twilio.HandleMediaStream)
	}

	// Protected API & WebSocket endpoints (for PWA & Laptop Agent)
	mux.Handle("GET /ws", s.requireSecret(http.HandlerFunc(s.hub.ServeWS)))
	mux.Handle("GET /api/state", s.requireSecret(http.HandlerFunc(s.handleGetState)))
	mux.Handle("POST /api/presence", s.requireSecret(http.HandlerFunc(s.handleSetPresence)))
	mux.Handle("POST /api/mute", s.requireSecret(http.HandlerFunc(s.handleSetMute)))
	mux.Handle("POST /api/quiet-hours", s.requireSecret(http.HandlerFunc(s.handleSetQuietHours)))
	mux.Handle("POST /api/persona", s.requireSecret(http.HandlerFunc(s.handleSetPersona)))
	mux.Handle("GET /api/items", s.requireSecret(http.HandlerFunc(s.handleListItems)))
	mux.Handle("POST /api/items", s.requireSecret(http.HandlerFunc(s.handleCreateItem)))
	mux.Handle("POST /api/items/{id}/action", s.requireSecret(http.HandlerFunc(s.handleItemAction)))
	mux.Handle("POST /api/items/{id}/simulate-tick", s.requireSecret(http.HandlerFunc(s.handleSimulateTick)))
	mux.Handle("POST /api/drafts", s.requireSecret(http.HandlerFunc(s.handleCreateDraft)))
	mux.Handle("POST /api/drafts/{id}/confirm", s.requireSecret(http.HandlerFunc(s.handleConfirmDraft)))
	mux.Handle("POST /api/live/session", s.requireSecret(http.HandlerFunc(s.handleCreateLiveSession)))
	mux.Handle("POST /api/live/tool-call", s.requireSecret(http.HandlerFunc(s.handleLiveToolCall)))
	mux.Handle("POST /api/antigravity/report", s.requireSecret(http.HandlerFunc(s.handleAntigravityReport)))
	mux.Handle("POST /api/skydive/step", s.requireSecret(http.HandlerFunc(s.handleSkyDiveStep)))
	mux.Handle("POST /api/skydive/report", s.requireSecret(http.HandlerFunc(s.handleSkyDiveReport)))
	mux.Handle("GET /api/memories", s.requireSecret(http.HandlerFunc(s.handleListMemories)))
	mux.Handle("POST /api/memories", s.requireSecret(http.HandlerFunc(s.handleUpsertMemory)))
	mux.Handle("DELETE /api/memories/{id}", s.requireSecret(http.HandlerFunc(s.handleDeleteMemory)))
	mux.Handle("GET /api/skills", s.requireSecret(http.HandlerFunc(s.handleListSkills)))
	mux.Handle("DELETE /api/skills/{slug}", s.requireSecret(http.HandlerFunc(s.handleDeleteSkill)))
	mux.Handle("POST /api/memory/reflect", s.requireSecret(http.HandlerFunc(s.handleReflectMemory)))
	mux.Handle("POST /api/mobile/announce", s.requireSecret(http.HandlerFunc(s.handleMobileAnnounce)))

	// Serve compiled static PWA directly on Backend port for daily-driver single-process ergonomics.
	if distDir := resolveStaticDistDir(s.cfg.FrontendDistDir); distDir != "" {
		mux.Handle("/", spaFileServer(distDir))
	}

	return s.corsMiddleware(mux)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"service": "piniance-brain",
		"time":    time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleGoogleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.authMgr.Enabled() {
		writeError(w, http.StatusBadRequest, "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured")
		return
	}
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	state := hex.EncodeToString(buf)

	s.oauthMu.Lock()
	s.oauthState = state
	s.oauthMu.Unlock()

	http.Redirect(w, r, s.authMgr.AuthURL(state), http.StatusTemporaryRedirect)
}

func (s *Server) handleGoogleCallback(w http.ResponseWriter, r *http.Request) {
	s.oauthMu.Lock()
	expected := s.oauthState
	s.oauthMu.Unlock()

	if expected == "" || r.URL.Query().Get("state") != expected {
		writeError(w, http.StatusBadRequest, "invalid oauth state")
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		writeError(w, http.StatusBadRequest, "missing authorization code")
		return
	}
	if err := s.authMgr.ExchangeAndSave(r.Context(), code); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.AppendLog(r.Context(), nil, "GOOGLE_OAUTH_CONNECTED", map[string]any{})
	writeJSON(w, http.StatusOK, map[string]any{
		"connected": true,
		"message":   "Google Calendar & Gmail connected to PiNiance Brain! You may close this tab.",
	})
}

func (s *Server) handleGetState(w http.ResponseWriter, r *http.Request) {
	settings, err := s.store.GetSettings(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	items, _ := s.store.ListTrackedItems(r.Context(), 50)
	drafts, _ := s.store.ListDraftReplies(r.Context(), 20)
	logs, _ := s.store.ListLogs(r.Context(), 120)
	tok, _ := s.store.GetOAuthToken(r.Context(), googleauth.ProviderGoogle)

	todayKey := time.Now().In(s.cfg.Location).Format("2006-01-02")
	sessionsToday := 0
	for _, entry := range logs {
		if entry.Action == "LIVE_SESSION_CREATED" && entry.CreatedAt.In(s.cfg.Location).Format("2006-01-02") == todayKey {
			sessionsToday++
		}
	}
	recentLogs := logs
	if len(recentLogs) > 40 {
		recentLogs = recentLogs[:40]
	}

	coreCount, archiveCount, _ := s.store.CountMemories(r.Context())
	allSkills, _ := s.skills.List()

	writeJSON(w, http.StatusOK, map[string]any{
		"settings":         settings,
		"google_connected": tok != nil,
		"telegram_enabled": s.cfg.HasTelegram(),
		"twilio_enabled":   s.cfg.HasTwilio(),
		"gemini_enabled":   s.cfg.GeminiAPIKey != "",
		"live_quota": map[string]any{
			"sessions_today": sessionsToday,
			"daily_limit":    20,
			"context_limit":  131072,
		},
		"memory_stats": map[string]any{
			"core_count":    coreCount,
			"archive_count": archiveCount,
			"skills_count":  len(allSkills),
		},
		"items":  nonNilSlice(items),
		"drafts": nonNilSlice(drafts),
		"logs":   nonNilSlice(recentLogs),
	})
}

func (s *Server) handleSetPresence(w http.ResponseWriter, r *http.Request) {
	var req struct {
		State domain.PresenceState `json:"state"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}

	switch req.State {
	case domain.PresenceAway, domain.PresenceOTW:
		settings, err := s.store.UpdatePresence(r.Context(), req.State)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "PRESENCE_UPDATED", map[string]any{"state": req.State})
		s.hub.BroadcastEvent("settings_updated", settings)
		writeJSON(w, http.StatusOK, map[string]any{"settings": settings})

	case domain.PresenceHome:
		meeting, err := s.engine.HandleUserArrivedHome(r.Context())
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		settings, _ := s.store.GetSettings(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{
			"settings":       settings,
			"active_meeting": meeting,
		})

	default:
		writeError(w, http.StatusBadRequest, "state must be AWAY, OTW, or HOME")
	}
}

func (s *Server) handleSetMute(w http.ResponseWriter, r *http.Request) {
	var req struct {
		IsMuted bool `json:"is_muted"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	settings, err := s.store.SetMuted(r.Context(), req.IsMuted)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	action := "KILL_SWITCH_ARMED"
	if req.IsMuted {
		action = "KILL_SWITCH_MUTED"
	}
	_ = s.store.AppendLog(r.Context(), nil, action, map[string]any{"via": "api"})
	s.hub.BroadcastEvent("settings_updated", settings)
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleSetQuietHours(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Start string `json:"start"`
		End   string `json:"end"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	settings, err := s.store.SetQuietHours(r.Context(), req.Start, req.End)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.BroadcastEvent("settings_updated", settings)
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleSetPersona(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VoiceName     string `json:"voice_name"`
		PersonaPrompt string `json:"persona_prompt"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	voiceName := strings.TrimSpace(req.VoiceName)
	if voiceName == "" {
		voiceName = "Puck"
	}
	allowedVoices := map[string]bool{
		"Puck":          true,
		"Zubenelgenubi": true,
		"Fenrir":        true,
		"Charon":        true,
		"Orus":          true,
		"Fola":          true,
	}
	if !allowedVoices[voiceName] {
		writeError(w, http.StatusBadRequest, "unsupported voice_name")
		return
	}
	settings, err := s.store.UpdateVoicePersona(r.Context(), voiceName, strings.TrimSpace(req.PersonaPrompt))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = s.store.AppendLog(r.Context(), nil, "PERSONA_UPDATED", map[string]any{"voice": voiceName})
	s.hub.BroadcastEvent("settings_updated", settings)
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleListItems(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListTrackedItems(r.Context(), 50)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": nonNilSlice(items)})
}

func (s *Server) handleCreateItem(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source      domain.ItemSource     `json:"source"`
		Title       string                `json:"title"`
		Summary     string                `json:"summary"`
		MeetingURL  string                `json:"meeting_url"`
		SenderEmail string                `json:"sender_email"`
		Tier        domain.EscalationTier `json:"tier"`
		IsEmergency bool                  `json:"is_emergency"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Title) == "" {
		writeError(w, http.StatusBadRequest, "title is required")
		return
	}
	if req.Source == "" {
		req.Source = domain.SourceCalendar
	}
	if req.Tier < 1 || req.Tier > 3 {
		req.Tier = domain.Tier1Scheduled
	}

	evTime := time.Now().Add(65 * time.Minute)
	item := domain.TrackedItem{
		Source:      req.Source,
		ExternalID:  "manual:" + strconv.FormatInt(time.Now().UnixNano(), 10),
		Title:       req.Title,
		Summary:     req.Summary,
		MeetingURL:  req.MeetingURL,
		SenderEmail: req.SenderEmail,
		EventTime:   &evTime,
		Tier:        req.Tier,
		IsEmergency: req.IsEmergency,
		Status:      domain.StatusPending,
		NextNotifAt: time.Now(),
	}
	saved, _, err := s.store.UpsertTrackedItem(r.Context(), item)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	id := saved.ID
	_ = s.store.AppendLog(r.Context(), &id, "MANUAL_ITEM_CREATED", map[string]any{"title": saved.Title, "tier": saved.Tier})
	s.hub.BroadcastEvent("item_updated", saved)
	writeJSON(w, http.StatusCreated, saved)
}

func (s *Server) handleItemAction(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid item id")
		return
	}
	var req struct {
		Action string `json:"action"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	item, err := s.engine.HandleUserAction(r.Context(), id, req.Action, time.Now())
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, item)
}

// handleSimulateTick forces an item to become immediately due and processes one escalation step.
func (s *Server) handleSimulateTick(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid item id")
		return
	}
	item, err := s.store.GetTrackedItem(r.Context(), id)
	if err != nil || item == nil {
		writeError(w, http.StatusNotFound, "item not found")
		return
	}
	item.NextNotifAt = time.Now().Add(-1 * time.Second)
	_ = s.store.UpdateTrackedItem(r.Context(), *item)

	if _, err := s.engine.ProcessDue(r.Context(), time.Now()); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	updated, _ := s.store.GetTrackedItem(r.Context(), id)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleCreateDraft(w http.ResponseWriter, r *http.Request) {
	var req struct {
		TrackedItemID int64  `json:"tracked_item_id"`
		Instruction   string `json:"instruction"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Instruction) == "" {
		writeError(w, http.StatusBadRequest, "tracked_item_id and instruction are required")
		return
	}
	item, err := s.store.GetTrackedItem(r.Context(), req.TrackedItemID)
	if err != nil || item == nil {
		writeError(w, http.StatusNotFound, "tracked item not found")
		return
	}

	tone, body, _ := s.aiSvc.DraftAdaptiveReply(r.Context(), item.SenderEmail, item.Title, item.Summary, req.Instruction)
	draft, err := s.store.CreateDraftReply(r.Context(), domain.DraftReply{
		TrackedItemID:   item.ID,
		Channel:         domain.SourceGmail,
		RecipientEmail:  item.SenderEmail,
		Subject:         item.Title,
		ThreadID:        item.ThreadID,
		Tone:            tone,
		UserInstruction: req.Instruction,
		DraftBody:       body,
		Status:          domain.DraftPendingConfirm,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	id := item.ID
	_ = s.store.AppendLog(r.Context(), &id, "DRAFT_CREATED_AWAITING_CONFIRM", map[string]any{
		"draft_id": draft.ID,
		"tone":     draft.Tone,
	})
	s.hub.BroadcastEvent("draft_created", draft)
	writeJSON(w, http.StatusCreated, draft)
}

// handleConfirmDraft enforces the mandatory explicit confirmation gate before Gmail send.
func (s *Server) handleConfirmDraft(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid draft id")
		return
	}
	var req struct {
		Action    string `json:"action"` // send | save_draft | discard
		DraftBody string `json:"draft_body,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}

	draft, err := s.store.GetDraftReply(r.Context(), id)
	if err != nil || draft == nil {
		writeError(w, http.StatusNotFound, "draft not found")
		return
	}
	if strings.TrimSpace(req.DraftBody) != "" {
		draft.DraftBody = req.DraftBody
	}

	switch strings.ToLower(req.Action) {
	case "send":
		if s.gmail != nil && s.authMgr.Enabled() {
			sentID, err := s.gmail.SendConfirmedReply(r.Context(), *draft)
			if err != nil {
				writeError(w, http.StatusBadGateway, err.Error())
				return
			}
			draft.ExternalDraftID = sentID
		} else {
			draft.ExternalDraftID = "dev-simulated-sent"
		}
		draft.Status = domain.DraftSent

	case "save_draft":
		if s.gmail != nil && s.authMgr.Enabled() {
			draftID, err := s.gmail.SaveGmailDraft(r.Context(), *draft)
			if err != nil {
				writeError(w, http.StatusBadGateway, err.Error())
				return
			}
			draft.ExternalDraftID = draftID
		} else {
			draft.ExternalDraftID = "dev-simulated-draft"
		}
		draft.Status = domain.DraftSavedGmail

	case "discard":
		draft.Status = domain.DraftDiscarded

	default:
		writeError(w, http.StatusBadRequest, "action must be send, save_draft, or discard")
		return
	}

	if err := s.store.UpdateDraftReply(r.Context(), *draft); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	itemID := draft.TrackedItemID
	_ = s.store.AppendLog(r.Context(), &itemID, "DRAFT_"+string(draft.Status), map[string]any{
		"draft_id": draft.ID,
		"external": draft.ExternalDraftID,
	})
	s.hub.BroadcastEvent("draft_updated", draft)
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) handleCreateLiveSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ItemID int64  `json:"item_id"`
		Mode   string `json:"mode"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.Mode == "" {
		req.Mode = "pwa_webrtc_voice"
	}

	var item *domain.TrackedItem
	if req.ItemID > 0 {
		item, _ = s.store.GetTrackedItem(r.Context(), req.ItemID)
	}

	settings, _ := s.store.GetSettings(r.Context())
	coreMemories, _ := s.store.ListMemories(r.Context(), "core", 35)
	allSkills, _ := s.skills.List()
	var skillNames []string
	for _, sk := range allSkills {
		skillNames = append(skillNames, fmt.Sprintf("- %s (triggers: %s)", sk.Name, strings.Join(sk.Triggers, ", ")))
	}
	creds, err := s.aiSvc.CreateLiveWebRTCSessionWithContext(
		r.Context(), item, req.Mode, settings.VoiceName, settings.PersonaPrompt, coreMemories, strings.Join(skillNames, "\n"),
	)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	_ = s.store.AppendLog(r.Context(), nil, "LIVE_SESSION_CREATED", map[string]any{
		"mode":  req.Mode,
		"voice": creds.Voice,
		"model": creds.Model,
	})
	writeJSON(w, http.StatusOK, creds)
}

func (s *Server) handleLiveToolCall(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}

	switch req.Name {
	case "set_user_state":
		stStr, _ := req.Args["state"].(string)
		st := domain.PresenceState(strings.ToUpper(stStr))
		if st == domain.PresenceHome {
			meeting, err := s.engine.HandleUserArrivedHome(r.Context())
			if err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "state": "HOME", "active_meeting": meeting})
			return
		}
		if idFloat, ok := req.Args["item_id"].(float64); ok && int64(idFloat) > 0 && st == domain.PresenceOTW {
			item, err := s.engine.HandleUserAction(r.Context(), int64(idFloat), "otw", time.Now())
			if err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "state": "OTW", "item": item})
			return
		}
		settings, err := s.store.UpdatePresence(r.Context(), st)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.hub.BroadcastEvent("settings_updated", settings)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "settings": settings})

	case "draft_email_reply":
		idFloat, _ := req.Args["item_id"].(float64)
		instruction, _ := req.Args["instruction"].(string)
		item, err := s.store.GetTrackedItem(r.Context(), int64(idFloat))
		if err != nil || item == nil {
			writeError(w, http.StatusNotFound, "tracked item not found")
			return
		}
		tone, body, _ := s.aiSvc.DraftAdaptiveReply(r.Context(), item.SenderEmail, item.Title, item.Summary, instruction)
		draft, err := s.store.CreateDraftReply(r.Context(), domain.DraftReply{
			TrackedItemID:   item.ID,
			Channel:         domain.SourceGmail,
			RecipientEmail:  item.SenderEmail,
			Subject:         item.Title,
			ThreadID:        item.ThreadID,
			Tone:            tone,
			UserInstruction: instruction,
			DraftBody:       body,
			Status:          domain.DraftPendingConfirm,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.hub.BroadcastEvent("draft_created", draft)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "draft": draft})

	case "open_app":
		var apps []string
		if rawList, ok := req.Args["apps"].([]any); ok {
			for _, v := range rawList {
				if name, ok := v.(string); ok {
					clean := strings.ToLower(strings.TrimSpace(name))
					if isWhitelistedApp(clean) {
						apps = append(apps, clean)
					}
				}
			}
		}
		if single, ok := req.Args["app"].(string); ok {
			clean := strings.ToLower(strings.TrimSpace(single))
			if isWhitelistedApp(clean) {
				apps = append(apps, clean)
			}
		}
		if len(apps) == 0 {
			writeError(w, http.StatusBadRequest, "no whitelisted apps provided")
			return
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"apps":    apps,
				"message": "Desktop Overlay (piniance-desktop.exe) belum aktif/terhubung. Minta Bos jalankan piniance-desktop.exe dulu.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_OPEN_APP", map[string]any{"apps": apps})
		s.hub.BroadcastEvent("laptop_open_app", map[string]any{"apps": apps})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "executed",
			"apps":    apps,
			"message": "Perintah open_app dikirim ke Desktop Overlay yang aktif.",
		})

	case "close_app":
		var apps []string
		if rawList, ok := req.Args["apps"].([]any); ok {
			for _, v := range rawList {
				if name, ok := v.(string); ok {
					clean := strings.ToLower(strings.TrimSpace(name))
					if isClosableApp(clean) {
						apps = append(apps, clean)
					}
				}
			}
		}
		if single, ok := req.Args["app"].(string); ok {
			clean := strings.ToLower(strings.TrimSpace(single))
			if isClosableApp(clean) {
				apps = append(apps, clean)
			}
		}
		if len(apps) == 0 {
			writeError(w, http.StatusBadRequest, "no closable whitelisted apps provided")
			return
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"apps":    apps,
				"message": "Desktop Overlay (piniance-desktop.exe) belum aktif, tidak bisa menutup aplikasi di laptop.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_CLOSE_APP", map[string]any{"apps": apps})
		s.hub.BroadcastEvent("laptop_close_app", map[string]any{"apps": apps})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "executed",
			"apps":    apps,
			"message": "Perintah close_app dikirim ke Desktop Overlay yang aktif.",
		})

	case "get_active_window":
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"message": "Desktop Overlay belum aktif sehingga tidak bisa membaca jendela aktif di laptop.",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "overlay_only",
			"message": "Gunakan PiNiance Desktop Overlay (Right Alt) di laptop untuk inspeksi jendela aktif secara instan.",
		})

	case "browser_pilot":
		action, _ := req.Args["action"].(string)
		action = strings.ToLower(strings.TrimSpace(action))
		allowedActions := map[string]bool{
			"yt_music_play":      true,
			"yt_music_queue":     true,
			"yt_music_toggle":    true,
			"youtube_play":       true,
			"open_and_highlight": true,
		}
		if !allowedActions[action] {
			writeError(w, http.StatusBadRequest, "unsupported browser_pilot action")
			return
		}
		query, _ := req.Args["query"].(string)
		targetURL, _ := req.Args["url"].(string)
		if action == "open_and_highlight" && !isAllowedOpenURL(targetURL) {
			writeError(w, http.StatusBadRequest, "url is not in the safe allowlist")
			return
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"message": "Desktop Overlay belum aktif, Browser Pilot tidak bisa dijalankan di laptop.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_BROWSER_PILOT", map[string]any{
			"action": action,
			"query":  strings.TrimSpace(query),
			"url":    strings.TrimSpace(targetURL),
		})
		s.hub.BroadcastEvent("laptop_browser_pilot", map[string]any{
			"action": action,
			"query":  strings.TrimSpace(query),
			"url":    strings.TrimSpace(targetURL),
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "dispatched",
			"action":  action,
			"query":   strings.TrimSpace(query),
			"message": "Perintah Browser Pilot dikirim ke Chrome PiNiance di laptop Bos.",
		})

	case "confirm_pending_action":
		approve, _ := req.Args["approve"].(bool)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"approve": approve,
			"message": "Keputusan konfirmasi dicatat.",
		})

	case "open_url":
		targetURL, _ := req.Args["url"].(string)
		targetURL = strings.TrimSpace(targetURL)
		if !isAllowedOpenURL(targetURL) {
			writeError(w, http.StatusBadRequest, "url is not in the safe allowlist")
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_OPEN_URL", map[string]any{"url": targetURL})
		agentOnline := s.hub.HasOnlineAgent()
		if agentOnline {
			s.hub.BroadcastEvent("laptop_open_url", map[string]any{"url": targetURL})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"status":           "executed",
			"url":              targetURL,
			"agent_online":     agentOnline,
			"open_in_browser":  !agentOnline,
			"message":          "URL disiapkan untuk dibuka.",
		})

	case "media_control":
		action, _ := req.Args["action"].(string)
		action = strings.ToLower(strings.TrimSpace(action))
		allowedMedia := map[string]bool{
			"volume_up": true, "volume_down": true, "mute_toggle": true,
			"play_pause": true, "next_track": true, "prev_track": true,
		}
		if !allowedMedia[action] {
			writeError(w, http.StatusBadRequest, "unsupported media action")
			return
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"message": "Desktop Overlay (piniance-desktop.exe) belum aktif, tidak bisa kontrol media laptop.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_MEDIA_CONTROL", map[string]any{"action": action})
		s.hub.BroadcastEvent("laptop_media_control", map[string]any{"action": action})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "executed",
			"action":  action,
			"message": "Sent media_control to laptop companion.",
		})

	case "power_action":
		action, _ := req.Args["action"].(string)
		action = strings.ToLower(strings.TrimSpace(action))
		if action != "lock" && action != "sleep" {
			writeError(w, http.StatusBadRequest, "power action must be lock or sleep")
			return
		}
		confirmed, _ := req.Args["confirmed"].(bool)
		if !confirmed {
			_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_POWER_GATED", map[string]any{"action": action})
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":                    false,
				"status":                "confirmation_required",
				"requires_confirmation": true,
				"action":                action,
				"task":                  "Laptop power action: " + action,
				"message":               "Power action requires explicit confirmation from Bos.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "LAPTOP_POWER_EXECUTED", map[string]any{"action": action})
		s.hub.BroadcastEvent("laptop_power_action", map[string]any{"action": action, "confirmed": true})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "executed",
			"action":  action,
			"message": "Confirmed power_action dispatched to laptop companion.",
		})

	case "get_today_schedule":
		hours := 24
		if hFloat, ok := req.Args["hours"].(float64); ok && int(hFloat) > 0 {
			hours = int(hFloat)
			if hours > 72 {
				hours = 72
			}
		}
		items, _ := s.store.ListTrackedItems(r.Context(), 25)
		var upcoming []watcher.UpcomingEvent
		calLinked := false
		if s.calendar != nil && s.authMgr != nil && s.authMgr.Enabled() {
			if evs, err := s.calendar.ListUpcomingEvents(r.Context(), hours); err == nil {
				upcoming = evs
				calLinked = true
			}
		}
		nowLoc := time.Now().In(s.cfg.Location)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"timezone":         s.cfg.Timezone,
			"now_local":        nowLoc.Format("Mon, 02 Jan 2006 15:04 WIB"),
			"lookahead_hours":  hours,
			"google_connected": calLinked,
			"calendar_events":  nonNilSlice(upcoming),
			"tracked_items":    nonNilSlice(items),
		})

	case "create_calendar_event":
		title, _ := req.Args["title"].(string)
		title = strings.TrimSpace(title)
		startRaw, _ := req.Args["start_time"].(string)
		startRaw = strings.TrimSpace(startRaw)
		if title == "" || startRaw == "" {
			writeError(w, http.StatusBadRequest, "title and start_time are required")
			return
		}
		startTime, err := parseFlexibleLocalTime(startRaw, s.cfg.Location)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid start_time format; use RFC3339 e.g. 2026-12-31T10:00:00+07:00")
			return
		}
		durMins := 60
		if dFloat, ok := req.Args["duration_minutes"].(float64); ok && int(dFloat) > 0 {
			durMins = int(dFloat)
			if durMins < 15 {
				durMins = 15
			}
			if durMins > 480 {
				durMins = 480
			}
		}
		endTime := startTime.Add(time.Duration(durMins) * time.Minute)
		description, _ := req.Args["description"].(string)
		location, _ := req.Args["location"].(string)
		trackReminder := true
		if tr, ok := req.Args["track_reminder"].(bool); ok {
			trackReminder = tr
		}

		var createdEvent *watcher.UpcomingEvent
		googleSynced := false
		if s.calendar != nil && s.authMgr != nil && s.authMgr.Enabled() {
			ev, err := s.calendar.CreateEvent(r.Context(), watcher.CreateEventInput{
				Title:       title,
				Description: description,
				Location:    location,
				StartTime:   startTime,
				EndTime:     endTime,
				TimeZone:    s.cfg.Timezone,
			})
			if err != nil {
				errMsg := err.Error()
				if strings.Contains(strings.ToLower(errMsg), "insufficient") || strings.Contains(errMsg, "403") {
					writeJSON(w, http.StatusOK, map[string]any{
						"ok":           false,
						"status":       "reauth_required",
						"reauth_url":   s.cfg.PublicBaseURL + "/auth/google/login",
						"message":      "Izin Google Calendar perlu diperbarui sekali untuk bisa membuat jadwal baru. Minta Bos buka /auth/google/login dulu.",
					})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":      false,
					"status":  "google_calendar_error",
					"message": "Gagal menyimpan ke Google Calendar: " + errMsg,
				})
				return
			}
			createdEvent = ev
			googleSynced = true
		}

		var trackedItem *domain.TrackedItem
		if trackReminder {
			extID := "voicecal:" + strconv.FormatInt(time.Now().UnixNano(), 10)
			if createdEvent != nil && createdEvent.ID != "" {
				extID = "gcal:" + createdEvent.ID
			}
			stCopy := startTime
			tier := domain.Tier1Scheduled
			nextAt := startTime.Add(-60 * time.Minute)
			if time.Until(startTime) <= 60*time.Minute {
				tier = domain.Tier3Critical
				nextAt = time.Now()
			}
			saved, _, saveErr := s.store.UpsertTrackedItem(r.Context(), domain.TrackedItem{
				Source:      domain.SourceCalendar,
				ExternalID:  extID,
				Title:       title,
				Summary:     strings.TrimSpace(description),
				EventTime:   &stCopy,
				Tier:        tier,
				Status:      domain.StatusPending,
				NextNotifAt: nextAt,
			})
			if saveErr == nil {
				trackedItem = &saved
				id := saved.ID
				_ = s.store.AppendLog(r.Context(), &id, "CALENDAR_EVENT_CREATED", map[string]any{
					"title":         title,
					"start_time":    startTime.Format(time.RFC3339),
					"google_synced": googleSynced,
				})
				s.hub.BroadcastEvent("item_updated", saved)
			}
		}

		msg := fmt.Sprintf("Jadwal '%s' (%s) sudah dicatat.", title, startTime.In(s.cfg.Location).Format("02 Jan 15:04 WIB"))
		if googleSynced {
			msg = fmt.Sprintf("Jadwal '%s' (%s) sudah masuk ke Google Calendar kamu, Bos!", title, startTime.In(s.cfg.Location).Format("02 Jan 15:04 WIB"))
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":            true,
			"status":        "created",
			"google_synced": googleSynced,
			"event":         createdEvent,
			"tracked_item":  trackedItem,
			"message":       msg,
		})

	case "save_memory":
		key, _ := req.Args["key"].(string)
		key = strings.ToLower(strings.TrimSpace(strings.ReplaceAll(key, " ", "_")))
		content, _ := req.Args["content"].(string)
		content = strings.TrimSpace(content)
		if key == "" || content == "" {
			writeError(w, http.StatusBadRequest, "key and content are required")
			return
		}
		cat, _ := req.Args["category"].(string)
		tier, _ := req.Args["tier"].(string)
		saved, err := s.store.UpsertMemory(r.Context(), domain.UserMemory{
			Key:        key,
			Category:   domain.MemoryCategory(strings.ToLower(strings.TrimSpace(cat))),
			Tier:       domain.MemoryTier(strings.ToLower(strings.TrimSpace(tier))),
			Content:    content,
			Confidence: 90,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "MEMORY_SAVED", map[string]any{"key": saved.Key, "tier": saved.Tier})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "memory": saved})

	case "recall_memory":
		query, _ := req.Args["query"].(string)
		query = strings.TrimSpace(query)
		if query == "" {
			writeError(w, http.StatusBadRequest, "query is required")
			return
		}
		mems, _ := s.store.SearchMemories(r.Context(), query, 8)
		matchedSkills := s.skills.Match(query, "", 2)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"memories": nonNilSlice(mems),
			"skills":   nonNilSlice(matchedSkills),
		})

	case "skydive_gui":
		goal, _ := req.Args["goal"].(string)
		goal = strings.TrimSpace(goal)
		if goal == "" {
			writeError(w, http.StatusBadRequest, "goal is required")
			return
		}
		maxSteps := 35
		if mFloat, ok := req.Args["max_steps"].(float64); ok && int(mFloat) > 0 {
			maxSteps = int(mFloat)
			if maxSteps > 35 {
				maxSteps = 35
			}
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"goal":    goal,
				"message": "Desktop Companion (piniance-desktop.exe) belum aktif, SkyDive GUI tidak bisa dijalankan di laptop.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "SKYDIVE_DISPATCHED", map[string]any{
			"goal":      goal,
			"max_steps": maxSteps,
		})
		s.hub.BroadcastEvent("laptop_skydive_gui", map[string]any{
			"goal":      goal,
			"max_steps": maxSteps,
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"status":    "started",
			"goal":      goal,
			"max_steps": maxSteps,
			"message":   "SkyDive Engine dimulai di laptop Bos (klik tombol STOP di atas layar atau pencet Esc 2x kapan aja untuk berhenti).",
		})

	case "delegate_to_antigravity":
		task, _ := req.Args["task"].(string)
		task = strings.TrimSpace(task)
		if task == "" {
			writeError(w, http.StatusBadRequest, "task is required")
			return
		}
		reqConfirm, _ := req.Args["requires_confirmation"].(bool)
		confirmed, _ := req.Args["confirmed"].(bool)
		if !confirmed && (reqConfirm || isDestructiveTask(task)) {
			_ = s.store.AppendLog(r.Context(), nil, "ANTIGRAVITY_TASK_GATED", map[string]any{"task": task})
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":                    false,
				"status":                "confirmation_required",
				"requires_confirmation": true,
				"message":               "Destructive or external-send task blocked until Mandor explicitly confirms.",
				"task":                  task,
			})
			return
		}
		if !s.hub.HasOnlineAgent() {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      false,
				"status":  "desktop_offline",
				"task":    task,
				"message": "Desktop Overlay (piniance-desktop.exe) belum aktif, sehingga tidak bisa meneruskan tugas ke Antigravity lokal.",
			})
			return
		}
		_ = s.store.AppendLog(r.Context(), nil, "ANTIGRAVITY_TASK_DELEGATED", map[string]any{"task": task})
		s.hub.BroadcastEvent("delegate_antigravity", map[string]any{
			"task":      task,
			"confirmed": confirmed,
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"status":  "delegated",
			"task":    task,
			"message": "Task dispatched to local Antigravity companion.",
		})

	default:
		writeError(w, http.StatusBadRequest, "unsupported tool name")
	}
}

// handleAntigravityReport receives async completion summaries from Desktop Overlay's agy CLI runner,
// persists them to audit logs, broadcasts to PWA, and pushes a clean report to Telegram.
func (s *Server) handleAntigravityReport(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Task    string `json:"task"`
		OK      bool   `json:"ok"`
		Summary string `json:"summary"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Task) == "" {
		writeError(w, http.StatusBadRequest, "task is required")
		return
	}
	task := strings.TrimSpace(req.Task)
	summary := strings.TrimSpace(req.Summary)
	if summary == "" {
		if req.OK {
			summary = "Tugas selesai tanpa output tambahan."
		} else {
			summary = "Tugas gagal dijalankan oleh Antigravity CLI."
		}
	}
	if len(summary) > 1200 {
		summary = summary[:1200] + "..."
	}

	action := "ANTIGRAVITY_TASK_COMPLETED"
	icon := "✅"
	statusLabel := "Selesai"
	if !req.OK {
		action = "ANTIGRAVITY_TASK_FAILED"
		icon = "⚠️"
		statusLabel = "Gagal"
	}

	_ = s.store.AppendLog(r.Context(), nil, action, map[string]any{
		"task":    task,
		"ok":      req.OK,
		"summary": summary,
	})

	payload := map[string]any{
		"task":    task,
		"ok":      req.OK,
		"summary": summary,
	}
	s.hub.BroadcastEvent("antigravity_result", payload)

	if s.notifier != nil {
		msg := fmt.Sprintf("%s Antigravity %s\nTugas: %s\n\nHasil:\n%s", icon, statusLabel, task, summary)
		go func() {
			notifyCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_ = s.notifier.SendText(notifyCtx, msg)
		}()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"logged":   action,
		"notified": s.notifier != nil,
	})
}

// handleSkyDiveStep accepts an on-demand screenshot + Windows UIA tree from Desktop Companion,
// plans the next single GUI action via gemini-helium Vision, and applies server-side Freefall safety gates.
func (s *Server) handleSkyDiveStep(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 12<<20) // 12 MB ceiling for loopback downscaled frames
	var req ai.SkyDiveStepRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid skydive payload: "+err.Error())
		return
	}
	if strings.TrimSpace(req.Goal) == "" {
		writeError(w, http.StatusBadRequest, "goal is required")
		return
	}
	if req.MaxSteps <= 0 || req.MaxSteps > 35 {
		req.MaxSteps = 35
	}

	// Progressive Disclosure: inject only matching 1-2 skills/*.md playbooks + top workflow memories!
	matched := s.skills.Match(req.Goal, req.ActiveWindow, 2)
	req.MatchedSkills = memory.FormatMatchedForPrompt(matched)
	if coreMems, err := s.store.ListMemories(r.Context(), "core", 15); err == nil {
		for _, m := range coreMems {
			req.CoreMemories = append(req.CoreMemories, fmt.Sprintf("- [%s] %s", m.Category, m.Content))
		}
	}

	stepCtx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()

	decision, err := s.aiSvc.PlanSkyDiveStep(stepCtx, req)
	if err != nil {
		if errors.Is(err, ai.ErrAllModelsQuotaExhausted) {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"error":           err.Error(),
				"quota_exhausted": true,
			})
			return
		}
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	_ = s.store.AppendLog(r.Context(), nil, "SKYDIVE_STEP", map[string]any{
		"goal":    req.Goal,
		"step":    req.Step,
		"action":  decision.Action,
		"thought": decision.Thought,
		"model":   decision.ModelUsed,
		"risky":   decision.Risky,
	})
	writeJSON(w, http.StatusOK, decision)
}

func (s *Server) handleListMemories(w http.ResponseWriter, r *http.Request) {
	tier := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("tier")))
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	var (
		list []domain.UserMemory
		err  error
	)
	if q != "" {
		list, err = s.store.SearchMemories(r.Context(), q, 30)
	} else {
		list, err = s.store.ListMemories(r.Context(), tier, 100)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	coreCount, archiveCount, _ := s.store.CountMemories(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"core_count":    coreCount,
		"archive_count": archiveCount,
		"memories":      nonNilSlice(list),
	})
}

func (s *Server) handleUpsertMemory(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key        string `json:"key"`
		Category   string `json:"category"`
		Tier       string `json:"tier"`
		Content    string `json:"content"`
		Confidence int    `json:"confidence"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	key := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(req.Key, " ", "_")))
	content := strings.TrimSpace(req.Content)
	if key == "" || content == "" {
		writeError(w, http.StatusBadRequest, "key and content are required")
		return
	}
	saved, err := s.store.UpsertMemory(r.Context(), domain.UserMemory{
		Key:        key,
		Category:   domain.MemoryCategory(strings.ToLower(strings.TrimSpace(req.Category))),
		Tier:       domain.MemoryTier(strings.ToLower(strings.TrimSpace(req.Tier))),
		Content:    content,
		Confidence: req.Confidence,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteMemory(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid memory id")
		return
	}
	if err := s.store.DeleteMemory(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted_id": id})
}

func (s *Server) handleListSkills(w http.ResponseWriter, _ *http.Request) {
	list, err := s.skills.List()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"skills_dir": s.skills.Dir(),
		"skills":     nonNilSlice(list),
	})
}

func (s *Server) handleDeleteSkill(w http.ResponseWriter, r *http.Request) {
	slug := strings.TrimSpace(r.PathValue("slug"))
	if err := s.skills.DeleteLearnedSkill(slug); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted_slug": slug})
}

// handleReflectMemory executes the Hermes-Lite closed learning loop on recent transcripts + audit logs.
func (s *Server) handleReflectMemory(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Transcript []string `json:"transcript"`
		Force      bool     `json:"force"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)

	// Debounce automatic background reflections to at most once every 45s unless manually forced.
	s.reflectMu.Lock()
	if !req.Force && time.Since(s.lastReflectAt) < 45*time.Second {
		s.reflectMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "skipped": true, "summary": "Reflection debounced."})
		return
	}
	s.lastReflectAt = time.Now()
	s.reflectMu.Unlock()

	existingCore, _ := s.store.ListMemories(r.Context(), "core", 35)
	logs, _ := s.store.ListLogs(r.Context(), 15)
	var logLines []string
	for _, l := range logs {
		logLines = append(logLines, fmt.Sprintf("[%s] %s %s", l.CreatedAt.Format("15:04"), l.Action, string(l.Details)))
	}

	reflectCtx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()

	res, err := s.aiSvc.ReflectSession(reflectCtx, ai.ReflectionRequest{
		Transcript:   req.Transcript,
		RecentLogs:   logLines,
		ExistingCore: existingCore,
	})
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	savedMemories := 0
	for _, m := range res.Memories {
		if _, err := s.store.UpsertMemory(r.Context(), domain.UserMemory{
			Key:        m.Key,
			Category:   domain.MemoryCategory(m.Category),
			Tier:       domain.MemoryTier(m.Tier),
			Content:    m.Content,
			Confidence: m.Confidence,
		}); err == nil {
			savedMemories++
		}
	}

	skillSaved := ""
	if res.LearnedSkill != nil && strings.TrimSpace(res.LearnedSkill.Slug) != "" && strings.TrimSpace(res.LearnedSkill.Body) != "" {
		if sk, err := s.skills.UpsertLearnedSkill(
			res.LearnedSkill.Slug,
			res.LearnedSkill.Name,
			res.LearnedSkill.Triggers,
			res.LearnedSkill.Body,
		); err == nil {
			skillSaved = sk.Slug
		}
	}

	_ = s.store.AppendLog(r.Context(), nil, "HERMES_REFLECTED", map[string]any{
		"memories_saved": savedMemories,
		"skill_saved":    skillSaved,
		"model":          res.ModelUsed,
		"summary":        res.Summary,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"memories_saved": savedMemories,
		"skill_saved":    skillSaved,
		"model_used":     res.ModelUsed,
		"summary":        res.Summary,
	})
}

// handleSkyDiveReport logs SkyDive run completion/abort summaries and broadcasts a live toast + Telegram report.
func (s *Server) handleSkyDiveReport(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Goal    string `json:"goal"`
		OK      bool   `json:"ok"`
		Steps   int    `json:"steps"`
		Summary string `json:"summary"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Goal) == "" {
		writeError(w, http.StatusBadRequest, "goal is required")
		return
	}
	goal := strings.TrimSpace(req.Goal)
	summary := strings.TrimSpace(req.Summary)
	if summary == "" {
		if req.OK {
			summary = "SkyDive selesai menjalankan tugas GUI."
		} else {
			summary = "SkyDive dihentikan sebelum selesai."
		}
	}
	if len(summary) > 1000 {
		summary = summary[:1000] + "..."
	}

	action := "SKYDIVE_COMPLETED"
	icon := "🎯"
	statusLabel := "Selesai"
	if !req.OK {
		action = "SKYDIVE_ABORTED"
		icon = "🛑"
		statusLabel = "Berhenti"
	}

	_ = s.store.AppendLog(r.Context(), nil, action, map[string]any{
		"goal":    goal,
		"ok":      req.OK,
		"steps":   req.Steps,
		"summary": summary,
	})

	s.hub.BroadcastEvent("skydive_result", map[string]any{
		"goal":    goal,
		"ok":      req.OK,
		"steps":   req.Steps,
		"summary": summary,
	})

	if s.notifier != nil {
		msg := fmt.Sprintf("%s SkyDive %s (%d langkah)\nTugas: %s\n\nHasil:\n%s", icon, statusLabel, req.Steps, goal, summary)
		go func() {
			notifyCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_ = s.notifier.SendText(notifyCtx, msg)
		}()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"logged":   action,
		"notified": s.notifier != nil,
	})
}

// handleMobileAnnounce pushes the active HTTPS tunnel URL to Telegram so Bos can open the Mobile PWA in 1 tap.
func (s *Server) handleMobileAnnounce(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	targetURL := strings.TrimRight(strings.TrimSpace(req.URL), "/")
	if targetURL == "" {
		targetURL = strings.TrimRight(s.cfg.PublicBaseURL, "/")
	}
	if !strings.HasPrefix(targetURL, "https://") {
		writeError(w, http.StatusBadRequest, "https tunnel url is required")
		return
	}

	_ = s.store.AppendLog(r.Context(), nil, "MOBILE_TUNNEL_READY", map[string]any{"url": targetURL})
	mobileLink := targetURL + "/?tab=voice"
	front := strings.TrimRight(strings.TrimSpace(s.cfg.FrontendOrigin), "/")
	if strings.HasPrefix(front, "https://") && front != targetURL {
		mobileLink = fmt.Sprintf("%s/?tab=voice&api=%s", front, targetURL)
	}
	if s.notifier != nil {
		msg := fmt.Sprintf("📱 PiNiance Mobile PWA Aktif!\nTap link ini di HP (URL backend otomatis ke-update, API Secret tetap tersimpan):\n%s", mobileLink)
		_ = s.notifier.SendText(r.Context(), msg)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "url": targetURL, "mobile_link": mobileLink})
}

func resolveStaticDistDir(configured string) string {
	dir := strings.TrimSpace(configured)
	if dir == "" {
		return ""
	}
	idx := filepath.Join(dir, "index.html")
	if info, err := os.Stat(idx); err == nil && !info.IsDir() {
		return dir
	}
	return ""
}

func spaFileServer(distDir string) http.Handler {
	fs := http.FileServer(http.Dir(distDir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		clean := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
		if clean == "." || clean == "" {
			http.ServeFile(w, r, filepath.Join(distDir, "index.html"))
			return
		}
		candidate := filepath.Join(distDir, clean)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			fs.ServeHTTP(w, r)
			return
		}
		// SPA fallback for client routes
		http.ServeFile(w, r, filepath.Join(distDir, "index.html"))
	})
}

func isWhitelistedApp(name string) bool {
	allowed := map[string]bool{
		"chrome": true, "whatsapp": true, "spotify": true, "vscode": true,
		"discord": true, "explorer": true, "notepad": true, "terminal": true, "calculator": true,
	}
	return allowed[name]
}

func isClosableApp(name string) bool {
	allowed := map[string]bool{
		"chrome": true, "whatsapp": true, "spotify": true, "vscode": true,
		"discord": true, "notepad": true, "terminal": true, "calculator": true,
	}
	return allowed[name]
}

func isAllowedOpenURL(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if strings.HasPrefix(lower, "http://localhost:") || strings.HasPrefix(lower, "http://127.0.0.1:") {
		return true
	}
	if !strings.HasPrefix(lower, "https://") {
		return false
	}
	prefixes := []string{
		"https://meet.google.com/",
		"https://teams.microsoft.com/",
		"https://zoom.us/",
		"https://lms.telkomuniversity.ac.id",
		"https://github.com",
		"https://drive.google.com",
		"https://docs.google.com",
		"https://calendar.google.com",
		"https://mail.google.com",
		"https://www.youtube.com",
		"https://youtube.com",
		"https://m.youtube.com",
		"https://music.youtube.com",
		"https://youtu.be/",
		"https://vercel.com",
		"https://supabase.com",
		"https://gemini.google.com",
		"https://den.my.id",
	}
	for _, p := range prefixes {
		if strings.HasPrefix(lower, p) {
			return true
		}
	}
	return strings.Contains(lower, ".zoom.us/")
}

func isDestructiveTask(task string) bool {
	lower := strings.ToLower(task)
	gated := []string{
		"hapus ", "delete ", "rm ", "remove ", "format ", "wipe ", "overwrite ", "timpa ",
		"shutdown", "restart", "reboot", "matikan laptop", "matikan pc",
		"kirim email", "send email", "kirim wa", "send whatsapp",
	}
	for _, kw := range gated {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func (s *Server) requireSecret(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.APISecret == "" {
			next.ServeHTTP(w, r)
			return
		}
		provided := r.Header.Get("X-PiNiance-Secret")
		if provided == "" {
			provided = r.URL.Query().Get("secret")
		}
		if provided != s.cfg.APISecret {
			writeError(w, http.StatusUnauthorized, "unauthorized: invalid X-PiNiance-Secret")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && (origin == s.cfg.FrontendOrigin ||
			origin == s.cfg.PublicBaseURL ||
			strings.HasSuffix(origin, ".trycloudflare.com") ||
			strings.HasSuffix(origin, ".pages.dev") ||
			strings.HasPrefix(origin, "http://localhost:") ||
			strings.HasPrefix(origin, "http://127.0.0.1:") ||
			origin == "http://tauri.localhost" ||
			origin == "https://tauri.localhost" ||
			origin == "tauri://localhost") {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-PiNiance-Secret")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func nonNilSlice[T any](in []T) []T {
	if in == nil {
		return []T{}
	}
	return in
}

func parseFlexibleLocalTime(raw string, loc *time.Location) (time.Time, error) {
	if loc == nil {
		loc = time.FixedZone("WIB", 7*3600)
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t, nil
	}
	layouts := []string{
		"2006-01-02T15:04:05",
		"2006-01-02T15:04",
		"2006-01-02 15:04:05",
		"2006-01-02 15:04",
	}
	for _, layout := range layouts {
		if t, err := time.ParseInLocation(layout, raw, loc); err == nil {
			return t, nil
		}
	}
	return time.Time{}, fmt.Errorf("cannot parse time %q", raw)
}
