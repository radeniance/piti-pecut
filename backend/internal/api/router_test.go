package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
)

func TestAPI_EndToEndFlow(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := &config.Config{
		APISecret:             "test-secret",
		FrontendOrigin:        "http://localhost:5173",
		Location:              time.FixedZone("WIB", 7*3600),
		GeminiClassifierModel: "gemini-helium",
	}
	store := db.NewMemoryStore()
	aiSvc, _ := ai.NewService(context.Background(), cfg)
	authMgr := googleauth.NewManager(cfg, store)
	hub := NewHub(store, logger)
	engine := escalation.NewEngine(store, nil, nil, hub, cfg.Location, logger)
	srv := NewServer(cfg, store, authMgr, aiSvc, nil, engine, nil, hub, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Unauthorized call rejected
	resp, err := http.Get(ts.URL + "/api/state")
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without secret, got %v (err=%v)", resp.StatusCode, err)
	}
	resp.Body.Close()

	doReq := func(method, path string, body any) *http.Response {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("X-PiNiance-Secret", "test-secret")
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	// 2. Create manual item
	createRes := doReq(http.MethodPost, "/api/items", map[string]any{
		"source":       "gmail",
		"title":        "Revisi BAB 2 ERP",
		"summary":      "Mohon revisi malam ini",
		"sender_email": "dosen@telkomuniversity.ac.id",
		"meeting_url":  "https://meet.google.com/erp-meet",
		"tier":         3,
	})
	defer createRes.Body.Close()
	if createRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", createRes.StatusCode)
	}
	var item domain.TrackedItem
	_ = json.NewDecoder(createRes.Body).Decode(&item)

	// 3. Create adaptive draft (must start PENDING_CONFIRM, never auto-sent)
	draftRes := doReq(http.MethodPost, "/api/drafts", map[string]any{
		"tracked_item_id": item.ID,
		"instruction":     "bilang lagi otw pulang dan revisi beres malam ini",
	})
	defer draftRes.Body.Close()
	if draftRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 draft, got %d", draftRes.StatusCode)
	}
	var draft domain.DraftReply
	_ = json.NewDecoder(draftRes.Body).Decode(&draft)
	if draft.Status != domain.DraftPendingConfirm || draft.Tone != domain.ToneFormalAcademic {
		t.Fatalf("unexpected draft: %+v", draft)
	}

	// 4. Confirm draft -> save_draft
	confirmRes := doReq(http.MethodPost, "/api/drafts/"+strconv.FormatInt(draft.ID, 10)+"/confirm", map[string]any{
		"action": "save_draft",
	})
	defer confirmRes.Body.Close()
	if confirmRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 confirm draft, got %d", confirmRes.StatusCode)
	}

	// 5. Mark OTW then HOME -> returns active_meeting URL
	actRes := doReq(http.MethodPost, "/api/items/"+strconv.FormatInt(item.ID, 10)+"/action", map[string]any{"action": "otw"})
	actRes.Body.Close()
	homeRes := doReq(http.MethodPost, "/api/presence", map[string]any{"state": "HOME"})
	defer homeRes.Body.Close()
	var homeOut struct {
		ActiveMeeting *domain.TrackedItem `json:"active_meeting"`
	}
	_ = json.NewDecoder(homeRes.Body).Decode(&homeOut)
	if homeOut.ActiveMeeting == nil || homeOut.ActiveMeeting.MeetingURL != "https://meet.google.com/erp-meet" {
		t.Fatalf("expected active_meeting on HOME arrival, got %+v", homeOut)
	}

	// 6. Live tool delegate_to_antigravity: honest desktop_offline when no agent WS connected; destructive still gated
	safeDel := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "delegate_to_antigravity",
		"args": map[string]any{"task": "cek modul S4H00 di CeLOE LMS"},
	})
	defer safeDel.Body.Close()
	var safeOut map[string]any
	_ = json.NewDecoder(safeDel.Body).Decode(&safeOut)
	if safeOut["status"] != "desktop_offline" {
		t.Fatalf("expected honest desktop_offline when no agent connected, got %+v", safeOut)
	}

	dangerDel := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "delegate_to_antigravity",
		"args": map[string]any{"task": "hapus folder downloads sekarang"},
	})
	defer dangerDel.Body.Close()
	var dangerOut map[string]any
	_ = json.NewDecoder(dangerDel.Body).Decode(&dangerOut)
	if dangerOut["status"] != "confirmation_required" {
		t.Fatalf("expected destructive task to require confirmation, got %+v", dangerOut)
	}

	// 7. Voice & Persona update (male voice Puck / Charon)
	pRes := doReq(http.MethodPost, "/api/persona", map[string]any{
		"voice_name":     "Puck",
		"persona_prompt": "Lebih santai saat weekend",
	})
	defer pRes.Body.Close()
	if pRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 persona update, got %d", pRes.StatusCode)
	}

	// 8. Instant whitelisted laptop control tools (honest desktop_offline when no overlay connected, open_url browser fallback, gated power_action)
	appRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "open_app",
		"args": map[string]any{"apps": []string{"chrome", "whatsapp"}},
	})
	defer appRes.Body.Close()
	var appOut map[string]any
	_ = json.NewDecoder(appRes.Body).Decode(&appOut)
	if appRes.StatusCode != http.StatusOK || appOut["status"] != "desktop_offline" {
		t.Fatalf("expected honest desktop_offline for open_app without overlay, got %d %+v", appRes.StatusCode, appOut)
	}

	urlRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "open_url",
		"args": map[string]any{"url": "https://www.youtube.com"},
	})
	defer urlRes.Body.Close()
	var urlOut map[string]any
	_ = json.NewDecoder(urlRes.Body).Decode(&urlOut)
	if urlRes.StatusCode != http.StatusOK || urlOut["open_in_browser"] != true {
		t.Fatalf("expected open_url browser fallback when agent offline, got %d %+v", urlRes.StatusCode, urlOut)
	}

	medRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "media_control",
		"args": map[string]any{"action": "volume_up"},
	})
	defer medRes.Body.Close()
	if medRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 media_control, got %d", medRes.StatusCode)
	}

	pwrRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "power_action",
		"args": map[string]any{"action": "sleep"},
	})
	defer pwrRes.Body.Close()
	var pwrOut map[string]any
	_ = json.NewDecoder(pwrRes.Body).Decode(&pwrOut)
	if pwrOut["status"] != "confirmation_required" {
		t.Fatalf("expected power_action sleep to require confirmation, got %+v", pwrOut)
	}

	// 9. get_today_schedule live tool returns tracked items + local WIB timestamp
	schedRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "get_today_schedule",
		"args": map[string]any{"hours": 24},
	})
	defer schedRes.Body.Close()
	var schedOut map[string]any
	_ = json.NewDecoder(schedRes.Body).Decode(&schedOut)
	if schedRes.StatusCode != http.StatusOK || schedOut["ok"] != true {
		t.Fatalf("expected get_today_schedule ok=true, got %d %+v", schedRes.StatusCode, schedOut)
	}

	// 10. create_calendar_event live tool validates & creates tracked reminder (and Google Calendar when linked)
	futureStart := time.Now().Add(3 * time.Hour).Format("2006-01-02T15:04:05")
	calRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "create_calendar_event",
		"args": map[string]any{
			"title":            "Bimbingan Dosen ERP",
			"start_time":       futureStart,
			"duration_minutes": 45,
			"description":      "Review BAB 2",
		},
	})
	defer calRes.Body.Close()
	var calOut map[string]any
	_ = json.NewDecoder(calRes.Body).Decode(&calOut)
	if calRes.StatusCode != http.StatusOK || calOut["ok"] != true || calOut["status"] != "created" {
		t.Fatalf("expected create_calendar_event status=created, got %d %+v", calRes.StatusCode, calOut)
	}

	// 11. close_app and browser_pilot return honest desktop_offline when overlay is disconnected
	closeRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "close_app",
		"args": map[string]any{"apps": []string{"discord"}},
	})
	defer closeRes.Body.Close()
	var closeOut map[string]any
	_ = json.NewDecoder(closeRes.Body).Decode(&closeOut)
	if closeRes.StatusCode != http.StatusOK || closeOut["status"] != "desktop_offline" {
		t.Fatalf("expected honest desktop_offline for close_app, got %d %+v", closeRes.StatusCode, closeOut)
	}

	pilotRes := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "browser_pilot",
		"args": map[string]any{"action": "yt_music_play", "query": "About You The 1975"},
	})
	defer pilotRes.Body.Close()
	var pilotOut map[string]any
	_ = json.NewDecoder(pilotRes.Body).Decode(&pilotOut)
	if pilotRes.StatusCode != http.StatusOK || pilotOut["status"] != "desktop_offline" {
		t.Fatalf("expected honest desktop_offline for browser_pilot, got %d %+v", pilotRes.StatusCode, pilotOut)
	}

	// 12. GET /api/state exposes real live_quota daily counter
	stRes := doReq(http.MethodGet, "/api/state", nil)
	defer stRes.Body.Close()
	var stOut map[string]any
	_ = json.NewDecoder(stRes.Body).Decode(&stOut)
	if stOut["live_quota"] == nil {
		t.Fatalf("expected live_quota in /api/state response, got %+v", stOut)
	}

	// 13. Antigravity completion report logs and pushes notification
	fakeTG := &stubNotifier{}
	srv.AttachNotifier(fakeTG)
	repRes := doReq(http.MethodPost, "/api/antigravity/report", map[string]any{
		"task":    "cek status git piti-pecut",
		"ok":      true,
		"summary": "Branch main bersih, 0 file untracked.",
	})
	defer repRes.Body.Close()
	if repRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on antigravity report, got %d", repRes.StatusCode)
	}
	time.Sleep(40 * time.Millisecond)
	if fakeTG.Count() != 1 || !strings.Contains(fakeTG.Last(), "Branch main bersih") {
		t.Fatalf("expected Telegram notification with summary, got count=%d last=%q", fakeTG.Count(), fakeTG.Last())
	}
}

type stubNotifier struct {
	mu   sync.Mutex
	msgs []string
}

func (s *stubNotifier) SendText(_ context.Context, text string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.msgs = append(s.msgs, text)
	return nil
}

func (s *stubNotifier) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.msgs)
}

func (s *stubNotifier) Last() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.msgs) == 0 {
		return ""
	}
	return s.msgs[len(s.msgs)-1]
}

func TestStaticPWAServing(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>PiNiance SPA</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := &config.Config{
		APISecret:       "test-secret",
		FrontendDistDir: dir,
		Location:        time.FixedZone("WIB", 7*3600),
	}
	store := db.NewMemoryStore()
	hub := NewHub(store, logger)
	srv := NewServer(cfg, store, googleauth.NewManager(cfg, store), nil, nil, nil, nil, hub, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "PiNiance SPA") {
		t.Fatalf("expected static index.html, got %d %q", resp.StatusCode, string(body))
	}
}
