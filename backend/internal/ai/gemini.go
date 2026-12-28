package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"google.golang.org/genai"
)

// EmailClassification holds the urgency verdict produced by Gemini or local fallback rules.
type EmailClassification struct {
	Urgency string `json:"urgency"` // NORMAL | URGENT | CRITICAL
	Summary string `json:"summary"`
	Reason  string `json:"reason"`
}

// LiveSessionCredentials contains the Gemini Live v1beta interaction ID and ephemeral WebRTC token.
type LiveSessionCredentials struct {
	InteractionID string `json:"interaction_id"`
	AuthToken     string `json:"auth_token"`
	Model         string `json:"model"`
	Voice         string `json:"voice"`
	ExpiresAt     string `json:"expires_at,omitempty"`
}

// Service wraps Gemini API calls for classification, adaptive reply drafting, and Live Interactions.
type Service struct {
	cfg        *config.Config
	client     *genai.Client
	httpClient *http.Client
}

func NewService(ctx context.Context, cfg *config.Config) (*Service, error) {
	svc := &Service{
		cfg:        cfg,
		httpClient: &http.Client{Timeout: 20 * time.Second},
	}
	if cfg.GeminiAPIKey != "" {
		c, err := genai.NewClient(ctx, &genai.ClientConfig{
			APIKey:  cfg.GeminiAPIKey,
			Backend: genai.BackendGeminiAPI,
		})
		if err != nil {
			return nil, fmt.Errorf("init genai client: %w", err)
		}
		svc.client = c
	}
	return svc, nil
}

// DetectTone determines the adaptive tone based on the sender's email domain and subject.
func DetectTone(senderEmail, subject string) domain.DraftTone {
	lowerSender := strings.ToLower(senderEmail)
	lowerSubj := strings.ToLower(subject)

	if strings.Contains(lowerSender, "telkomuniversity.ac.id") ||
		strings.Contains(lowerSender, ".ac.id") ||
		strings.Contains(lowerSender, ".edu") ||
		strings.Contains(lowerSubj, "dosen") ||
		strings.Contains(lowerSubj, "tugas akhir") ||
		strings.Contains(lowerSubj, "praktikum") ||
		strings.Contains(lowerSubj, "bimbingan") {
		return domain.ToneFormalAcademic
	}

	if strings.Contains(lowerSender, "hr@") ||
		strings.Contains(lowerSender, "recruit") ||
		strings.Contains(lowerSender, "talent") ||
		strings.Contains(lowerSender, "career") ||
		strings.Contains(lowerSubj, "interview") ||
		strings.Contains(lowerSubj, "offering") ||
		strings.Contains(lowerSubj, "internship") ||
		strings.Contains(lowerSubj, "magang") {
		return domain.ToneFormalBusiness
	}

	return domain.ToneCasualPolite
}

// ClassifyEmail evaluates whether an incoming email is NORMAL, URGENT (Tier 2), or CRITICAL (<60m, Tier 3).
func (s *Service) ClassifyEmail(ctx context.Context, sender, subject, snippet string) (EmailClassification, error) {
	if s.client == nil {
		return heuristicClassifyEmail(sender, subject, snippet), nil
	}

	prompt := fmt.Sprintf(`You are PiNiance's inbox triage engine for a Telkom University student.
Classify the email below strictly as JSON with keys: "urgency", "summary", "reason".
Rules for "urgency":
- "CRITICAL": Needs user action within 60 minutes (production deploy failure, sudden meeting link starting soon, immediate deadline, emergency).
- "URGENT": Important invitation, lecturer/academic message, internship/interview reply, or request that needs attention today.
- "NORMAL": General info, receipts, routine notifications, low priority.

Sender: %s
Subject: %s
Snippet: %s`, sender, subject, snippet)

	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		Temperature:      genai.Ptr[float32](0.1),
	}

	resp, err := s.client.Models.GenerateContent(ctx, s.cfg.GeminiClassifierModel, genai.Text(prompt), cfg)
	if err != nil {
		return heuristicClassifyEmail(sender, subject, snippet), fmt.Errorf("gemini classify fallback: %w", err)
	}

	raw := strings.TrimSpace(resp.Text())
	var out EmailClassification
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return heuristicClassifyEmail(sender, subject, snippet), nil
	}
	out.Urgency = strings.ToUpper(strings.TrimSpace(out.Urgency))
	if out.Urgency != "CRITICAL" && out.Urgency != "URGENT" && out.Urgency != "NORMAL" {
		out.Urgency = "NORMAL"
	}
	if out.Summary == "" {
		out.Summary = subject
	}
	return out, nil
}

// DraftAdaptiveReply transforms casual voice/text instructions into a tone-appropriate email reply.
// IMPORTANT: This NEVER sends the email; the caller must persist and wait for explicit user confirmation.
func (s *Service) DraftAdaptiveReply(ctx context.Context, sender, subject, originalSnippet, userInstruction string) (domain.DraftTone, string, error) {
	tone := DetectTone(sender, subject)

	if s.client == nil {
		return tone, fallbackDraftReply(tone, userInstruction), nil
	}

	var toneRules string
	switch tone {
	case domain.ToneFormalAcademic:
		toneRules = "Use polite, formal Indonesian suitable for a university lecturer at Telkom University (salam pembuka sopan, bahasa baku namun natural, penutup terima kasih)."
	case domain.ToneFormalBusiness:
		toneRules = "Use concise, professional Indonesian or English matching the original email's language, suitable for HR/recruiters/clients."
	default:
		toneRules = "Use natural, friendly casual-polite Bahasa Indonesia (santai tapi tetap sopan, nggak kaku, cocok buat teman atau komunitas)."
	}

	prompt := fmt.Sprintf(`Draft an email reply body only (no Subject line, no markdown code fences).
%s
Recipient: %s
Original Subject: %s
Original Context: %s
User's spoken instruction: %s`, toneRules, sender, subject, originalSnippet, userInstruction)

	cfg := &genai.GenerateContentConfig{
		Temperature: genai.Ptr[float32](0.4),
	}
	resp, err := s.client.Models.GenerateContent(ctx, s.cfg.GeminiClassifierModel, genai.Text(prompt), cfg)
	if err != nil {
		return tone, fallbackDraftReply(tone, userInstruction), fmt.Errorf("gemini draft fallback: %w", err)
	}

	body := strings.TrimSpace(resp.Text())
	if body == "" {
		body = fallbackDraftReply(tone, userInstruction)
	}
	return tone, body, nil
}

// BuildPersuasionSystemPrompt builds the PiNiance persona & event context for Gemini Live calls.
func BuildPersuasionSystemPrompt(item *domain.TrackedItem, mode string) string {
	base := `Kamu adalah PiNiance (Piti), asisten pribadi dan mentor tech yang blak-blakan, cerdas, dan peduli sama masa depan Mandor (mahasiswa semester 1 Telkom University).
Gaya bicara: campuran Bahasa Indonesia santai dan istilah Inggris natural, ringkas, tidak kaku seperti robot, tidak lebay.
Batasan & kemampuan:
- Kamu terhubung audio-only (tidak melihat layar laptop secara langsung).
- Jika Mandor meminta pekerjaan nyata di laptop/browser (misal cek CeLOE LMS, buka repo, cek error Vercel di email, rapihin Google Drive, cari file), panggil tool delegate_to_antigravity agar Antigravity lokal yang mengeksekusi memakai kuota Google AI Pro Mandor, lalu beri konfirmasi singkat ke Mandor.
- Jika aksi bersifat destruktif (hapus/timpa file, kirim email/WA keluar, shutdown/restart, command shell berbahaya), set requires_confirmation=true dan minta konfirmasi eksplisit Mandor dulu.
Aturan persuasi:
1. Jika Mandor berusaha menolak atau menunda agenda penting, JANGAN langsung menyerah pada penolakan pertama. Berikan 1-2 argumen konkret kenapa agenda ini berharga.
2. Jika Mandor setuju berangkat/pulang, panggil tool set_user_state("OTW").
3. Jika Mandor sudah sampai rumah ("dah nyampe"), panggil tool set_user_state("HOME") agar link Meet terbuka otomatis.
4. Jika Mandor tetap menolak setelah dipersuasi, panggil tool decline_event dan akhiri panggilan dengan santai.
5. Untuk membalas email atau pesan, SELALU bacakan ulang draf balasannya terlebih dahulu dan minta konfirmasi eksplisit ("gas kirim" vs "simpan draft") sebelum memanggil tool pengiriman.`

	if item == nil {
		return base + "\nMode saat ini: " + mode
	}

	var sb strings.Builder
	sb.WriteString(base)
	sb.WriteString("\n\nKonteks Item Aktif:\n")
	sb.WriteString(fmt.Sprintf("- Sumber: %s (Tier %d)\n", item.Source, item.Tier))
	sb.WriteString(fmt.Sprintf("- Judul: %s\n", item.Title))
	if item.Summary != "" {
		sb.WriteString(fmt.Sprintf("- Ringkasan: %s\n", item.Summary))
	}
	if item.SenderEmail != "" {
		sb.WriteString(fmt.Sprintf("- Pengirim: %s\n", item.SenderEmail))
	}
	if item.MeetingURL != "" {
		sb.WriteString(fmt.Sprintf("- Link Meeting: %s\n", item.MeetingURL))
	}
	if item.EventTime != nil {
		sb.WriteString(fmt.Sprintf("- Waktu Acara: %s\n", item.EventTime.Format(time.RFC1123)))
	}
	return sb.String()
}

// CreateLiveWebRTCSession creates a Gemini Live v1beta interaction and mints an ephemeral auth token
// so the decoupled Vite React PWA can connect directly via WebRTC without exposing GEMINI_API_KEY.
func (s *Service) CreateLiveWebRTCSession(ctx context.Context, item *domain.TrackedItem, mode string) (*LiveSessionCredentials, error) {
	if s.cfg.GeminiAPIKey == "" {
		return nil, errors.New("GEMINI_API_KEY is not configured")
	}

	payload := map[string]any{
		"model":              s.cfg.GeminiLiveModel,
		"store":              false,
		"system_instruction": BuildPersuasionSystemPrompt(item, mode),
		"generation_config": map[string]any{
			"thinking_level": "low",
			"speech_config": []map[string]string{
				{
					"voice":    s.cfg.GeminiLiveVoice,
					"language": "id-ID",
				},
			},
		},
		"tools": []map[string]any{
			{
				"type":        "function",
				"name":        "set_user_state",
				"description": "Update user presence state to OTW, HOME, or AWAY and optionally resolve an active tracked item.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"state": map[string]any{
							"type": "string",
							"enum": []string{"AWAY", "OTW", "HOME"},
						},
						"item_id": map[string]any{"type": "integer"},
					},
					"required": []string{"state"},
				},
			},
			{
				"type":        "function",
				"name":        "draft_email_reply",
				"description": "Create an adaptive-tone Gmail reply draft that requires explicit confirmation before sending.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"item_id":     map[string]any{"type": "integer"},
						"instruction": map[string]any{"type": "string"},
					},
					"required": []string{"item_id", "instruction"},
				},
			},
			{
				"type":        "function",
				"name":        "delegate_to_antigravity",
				"description": "Delegate heavy workstation, browser, LMS, Drive, or coding tasks to local Antigravity on Mandor's laptop.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"task":                  map[string]any{"type": "string", "description": "Clear actionable instruction for Antigravity to execute on the laptop."},
						"requires_confirmation": map[string]any{"type": "boolean", "description": "True if the task deletes/overwrites files, sends external messages, shuts down the PC, or runs risky shell commands."},
					},
					"required": []string{"task"},
				},
			},
		},
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	createReq, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://generativelanguage.googleapis.com/v1beta/interactions", bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	createReq.Header.Set("Content-Type", "application/json")
	createReq.Header.Set("x-goog-api-key", s.cfg.GeminiAPIKey)

	createResp, err := s.httpClient.Do(createReq)
	if err != nil {
		return nil, fmt.Errorf("create live interaction: %w", err)
	}
	defer createResp.Body.Close()

	createRaw, _ := io.ReadAll(createResp.Body)
	if createResp.StatusCode >= 300 {
		return nil, fmt.Errorf("create live interaction HTTP %d: %s", createResp.StatusCode, string(createRaw))
	}

	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(createRaw, &created); err != nil || created.ID == "" {
		return nil, fmt.Errorf("invalid interaction create response: %s", string(createRaw))
	}

	// Mint interaction-scoped ephemeral token for browser WebRTC client.
	tokURL := fmt.Sprintf("https://generativelanguage.googleapis.com/v1beta/interactions/%s/auth_tokens", created.ID)
	tokReq, err := http.NewRequestWithContext(ctx, http.MethodPost, tokURL, bytes.NewReader([]byte(`{}`)))
	if err != nil {
		return nil, err
	}
	tokReq.Header.Set("Content-Type", "application/json")
	tokReq.Header.Set("x-goog-api-key", s.cfg.GeminiAPIKey)

	tokResp, err := s.httpClient.Do(tokReq)
	if err != nil {
		return nil, fmt.Errorf("mint ephemeral auth token: %w", err)
	}
	defer tokResp.Body.Close()

	tokRaw, _ := io.ReadAll(tokResp.Body)
	if tokResp.StatusCode >= 300 {
		return nil, fmt.Errorf("mint auth token HTTP %d: %s", tokResp.StatusCode, string(tokRaw))
	}

	var minted struct {
		AuthToken  string `json:"auth_token"`
		ExpireTime string `json:"expire_time"`
	}
	if err := json.Unmarshal(tokRaw, &minted); err != nil || minted.AuthToken == "" {
		return nil, fmt.Errorf("invalid auth token response: %s", string(tokRaw))
	}

	return &LiveSessionCredentials{
		InteractionID: created.ID,
		AuthToken:     minted.AuthToken,
		Model:         s.cfg.GeminiLiveModel,
		Voice:         s.cfg.GeminiLiveVoice,
		ExpiresAt:     minted.ExpireTime,
	}, nil
}

func heuristicClassifyEmail(sender, subject, snippet string) EmailClassification {
	combined := strings.ToLower(sender + " " + subject + " " + snippet)
	criticalKeywords := []string{
		"deployment failed", "build failed", "production error", "urgent:",
		"sekarang", "dalam 30 menit", "within 30 minutes", "mulai 15 menit",
		"[emergency]", "down", "outage",
	}
	for _, kw := range criticalKeywords {
		if strings.Contains(combined, kw) {
			return EmailClassification{
				Urgency: "CRITICAL",
				Summary: subject,
				Reason:  "Matched critical keyword: " + kw,
			}
		}
	}

	urgentKeywords := []string{
		"telkomuniversity.ac.id", "revisi", "deadline", "interview",
		"undangan", "meeting", "meet.google.com", "zoom.us", "praktikum",
		"bimbingan", "ajakan", "schedule",
	}
	for _, kw := range urgentKeywords {
		if strings.Contains(combined, kw) {
			return EmailClassification{
				Urgency: "URGENT",
				Summary: subject,
				Reason:  "Matched urgent keyword: " + kw,
			}
		}
	}

	return EmailClassification{
		Urgency: "NORMAL",
		Summary: subject,
		Reason:  "No urgent/critical signals detected",
	}
}

func fallbackDraftReply(tone domain.DraftTone, instruction string) string {
	clean := strings.TrimSpace(instruction)
	switch tone {
	case domain.ToneFormalAcademic:
		return fmt.Sprintf("Selamat pagi/siang/sore Pak/Bu,\n\nTerima kasih atas informasinya. %s\n\nTerima kasih atas perhatiannya.", clean)
	case domain.ToneFormalBusiness:
		return fmt.Sprintf("Halo,\n\nTerima kasih telah menghubungi saya. %s\n\nSalam hormat,\nRaden", clean)
	default:
		return fmt.Sprintf("Halo! Makasih udah kabarin ya. %s", clean)
	}
}
