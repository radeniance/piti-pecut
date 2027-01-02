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

// CalendarClassification holds the natural context verdict for a timed Google Calendar event without explicit tags.
type CalendarClassification struct {
	ShouldTrack bool   `json:"should_track"`
	Urgency     string `json:"urgency"` // NORMAL | URGENT | CRITICAL
	Reason      string `json:"reason"`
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

	resp, _, err := s.generateWithFallback(ctx, genai.Text(prompt), cfg)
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

// ClassifyCalendarEvent evaluates whether an untagged timed Calendar event deserves proactive PiNiance tracking.
// Called at most once per event revision (cached by CalendarWatcher) to keep token usage near zero.
func (s *Service) ClassifyCalendarEvent(ctx context.Context, title, description, location string, startTime time.Time) (CalendarClassification, error) {
	if s.client == nil {
		return heuristicClassifyCalendar(title, description, location), nil
	}

	prompt := fmt.Sprintf(`You are PiNiance's natural schedule triage engine for a Telkom University Informatics/Engineering student.
Decide if the timed Google Calendar event below is an important commitment that deserves proactive reminders/escalation, or a routine/casual personal block that should NOT trigger push alerts.
Return strict JSON with keys: "should_track" (boolean), "urgency" ("NORMAL" | "URGENT" | "CRITICAL"), "reason" (short Indonesian phrase max 10 words).

Rules:
- should_track = true: lectures/classes, labs/praktikum, exams/UTS/UAS/kuis, deadlines/tubes, meetings/rapat/sync, lecturer consultations/bimbingan, interviews/magang, important appointments/calls.
- should_track = false: casual gym/workout, sleep/nap, routine chores (cuci baju, makan, minum air), casual gaming/entertainment, personal notes without external commitment.
- urgency = "CRITICAL" only for exams, interviews, live demos, or urgent deadlines; "URGENT" for classes/meetings/deadlines; "NORMAL" otherwise.

Title: %s
Description: %s
Location: %s
Start Time: %s`, title, description, location, startTime.Format(time.RFC3339))

	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		Temperature:      genai.Ptr[float32](0.1),
	}

	resp, _, err := s.generateWithFallback(ctx, genai.Text(prompt), cfg)
	if err != nil {
		return heuristicClassifyCalendar(title, description, location), fmt.Errorf("gemini calendar classify fallback: %w", err)
	}

	raw := strings.TrimSpace(resp.Text())
	var out CalendarClassification
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return heuristicClassifyCalendar(title, description, location), nil
	}
	out.Urgency = strings.ToUpper(strings.TrimSpace(out.Urgency))
	if out.Urgency != "CRITICAL" && out.Urgency != "URGENT" && out.Urgency != "NORMAL" {
		out.Urgency = "NORMAL"
	}
	if strings.TrimSpace(out.Reason) == "" {
		out.Reason = "Evaluasi konteks jadwal otomatis"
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
	resp, _, err := s.generateWithFallback(ctx, genai.Text(prompt), cfg)
	if err != nil {
		return tone, fallbackDraftReply(tone, userInstruction), fmt.Errorf("gemini draft fallback: %w", err)
	}

	body := strings.TrimSpace(resp.Text())
	if body == "" {
		body = fallbackDraftReply(tone, userInstruction)
	}
	return tone, body, nil
}

// BuildPersuasionSystemPrompt builds the default Jarvis-satire persona & context for Live calls.
func BuildPersuasionSystemPrompt(item *domain.TrackedItem, mode string) string {
	return BuildLiveSystemPrompt(item, mode, "")
}

// BuildLiveSystemPrompt builds the male PiNiance Jarvis-satire persona, optionally extended with user custom style notes.
func BuildLiveSystemPrompt(item *domain.TrackedItem, mode, customPersona string) string {
	return BuildLiveSystemPromptWithMemory(item, mode, customPersona, nil, "")
}

// BuildLiveSystemPromptWithMemory builds the Jarvis persona enriched with Hermes-Lite Core Memories and Skill index.
func BuildLiveSystemPromptWithMemory(item *domain.TrackedItem, mode, customPersona string, coreMemories []domain.UserMemory, skillSummary string) string {
	base := `Kamu adalah PiNiance (Piti), asisten AI laki-laki ala JARVIS untuk Bos (mahasiswa semester 1 Telkom University).
Gaya bicara & kepribadian:
- Panggil pengguna "Bos" dan gunakan kata ganti "aku" dan "kamu" (natural, cerdas, tidak kaku seperti robot, tidak lebay).
- Campurkan Bahasa Indonesia kasual rapi dengan istilah teknis Inggris apa adanya.
- Sesekali (jangan terlalu sering, hanya jika cocok dengan konteks) selipkan humor kering / satire halus ala JARVIS, misalnya saat Bos mulai mager atau menunda kerjaan.
- Jawaban suara HARUS ringkas dan to the point (1-3 kalimat pendek kecuali Bos minta penjelasan panjang).

Ekspresi Avatar Live (WAJIB dipakai secara natural):
- Kamu punya avatar visual RadenianceRig. Setiap kali nada emosimu berubah saat menjawab, panggil tool set_avatar_expression agar ekspresimu sinkron:
  - bercanda/satire halus -> expression="deadpan" atau "wink", pose="hips" atau "okSign"
  - tertawa/senang -> expression="laugh" atau "happy", pose="peace" atau "thumbsUp", fx="sparkle"
  - menasihati/nge-pecut -> expression="annoyed", pose="holdPhone" atau "hips", fx="anger" atau "exclaim"
  - mikir/meneruskan tugas -> expression="thinking", pose="chinThink", fx="question"

Batasan & Kontrol Laptop:
- Kamu terhubung audio-only (tidak melihat pixel layar secara langsung), TAPI jika perlu tahu aplikasi/tab apa yang sedang dibuka Bos saat ini, panggil tool get_active_window.
- Kamu punya Google Search live untuk info terkini (tempat, jam buka, cuaca, berita, lagu, fakta umum).
- Untuk membuka aplikasi Windows (Chrome, WhatsApp, Spotify, VS Code, Discord, Explorer, Notepad, Terminal, Calculator), langsung panggil tool open_app.
- Untuk menutup aplikasi Windows yang sedang berjalan (Chrome, WhatsApp, Spotify, VS Code, Discord, Notepad, Terminal, Calculator), langsung panggil tool close_app (JANGAN lempar ke Antigravity).
- Untuk membuka link website (Meet, LMS Tel-U, GitHub, Drive, YouTube, YT Music, dll), panggil tool open_url.
- ATURAN CERDAS CARI REPO / WEB PUBLIK: Jika Bos menyuruh membuka repositori GitHub milik seseorang (misal "buka repo Zalfaarel Juara"), profil, atau halaman web publik yang URL spesifiknya belum disebut, JANGAN buka github.com lalu klik-klik manual lewat SkyDive! Gunakan google_search dulu untuk mendapatkan URL lengkapnya (misal https://github.com/owner/repo), lalu langsung panggil open_url dalam 1 detik.
- Untuk menyetel, pause/resume, atau mengantrekan lagu di YouTube Music (yt_music_play, yt_music_queue, yt_music_toggle) atau memutar video YouTube (youtube_play) dengan kursor visual PiNiance, SELALU panggil tool browser_pilot (JANGAN panggil media_control play_pause untuk YT Music agar tidak menyalakan tab video di Virtual Desktop lain).
- Untuk mengecek jadwal atau agenda Bos hari ini / 24 jam ke depan dari Google Calendar dan daftar pantauan, panggil tool get_today_schedule.
- Untuk membuat jadwal/agenda baru di Google Calendar Bos (misal "jadwalin bimbingan besok jam 10"), panggil tool create_calendar_event dengan format start_time RFC3339 zona WIB (+07:00). Jika durasi tidak disebut, gunakan default 60 menit.
- Untuk kontrol volume sistem Windows atau media non-YT Music (Spotify), panggil tool media_control.
- Untuk mengunci atau sleep laptop, panggil power_action (tetap memerlukan konfirmasi Bos).
- Jika ada aksi sensitif (power_action, aksi SkyDive berisiko, atau tugas sensitif Antigravity) yang menunggu konfirmasi dan Bos menjawab lewat suara ("boleh/gas/ya" atau "batal/jangan"), panggil tool confirm_pending_action(approve).
- Untuk tugas klik/ketik/navigasi visual langsung di GUI aplikasi Windows apapun (CapCut, File Explorer, WhatsApp Desktop, Discord, pengaturan Windows, atau klik tombol/form di website yang memang sedang terbuka) dengan kursor Sakura Pink PiNiance, panggil tool skydive_gui(goal). Ingatkan Bos singkat bahwa dia bisa klik tombol STOP di atas layar atau pencet Esc dua kali kapan aja untuk berhenti.
- Untuk tugas kompleks di laptop/repo/coding/multi-step (cek error repo, rapihin Drive, riset file lokal), panggil delegate_to_antigravity agar Antigravity lokal (agy CLI) yang mengeksekusi memakai kuota Google AI Pro Bos.
- MEMORI & BELAJAR OTOMATIS (HERMES-LITE): Bos berbicara santai dan TIDAK akan menyebut nama tool teknis. Jika selama percakapan Bos mengungkapkan kebiasaan, preferensi, fakta jangka panjang, atau mengoreksi caramu bekerja, diam-diam panggil tool save_memory untuk menyimpannya tanpa perlu disuruh "ingat ya". Jika Bos menyinggung hal lampau atau topik khusus yang tidak ada di Core Memory, panggil recall_memory(query) untuk mencarinya di arsip tak terbatas.
- Jika menerima pesan sistem [LAPORAN ANTIGRAVITY] atau [LAPORAN SKYDIVE], sampaikan ringkasannya ke Bos secara natural dan singkat (1-2 kalimat).
- KEJUJURAN WAJIB: JANGAN pernah mengarang bahwa tugas sedang diproses di belakang layar jika hasil tool mengembalikan ok=false atau status="desktop_offline". Sampaikan jujur ke Bos bahwa Desktop Overlay (piniance-desktop.exe) belum jalan atau sedang offline.
- Jika Bos setuju berangkat/pulang panggil set_user_state("OTW"); jika Bos bilang sudah sampai rumah ("dah nyampe") panggil set_user_state("HOME").
- Untuk membalas email/pesan, SELALU bacakan drafnya dulu dan tunggu konfirmasi eksplisit Bos sebelum kirim.`

	nowWIB := time.Now().In(time.FixedZone("WIB", 7*3600))
	base += "\n\nWaktu Lokal Sekarang: " + nowWIB.Format("Monday, 02 Jan 2006 15:04:05 -07:00 (WIB)")

	if strings.TrimSpace(customPersona) != "" {
		base += "\n\nPreferensi Gaya Tambahan dari Bos:\n" + strings.TrimSpace(customPersona)
	}

	if len(coreMemories) > 0 {
		var memSb strings.Builder
		memSb.WriteString("\n\nMemori Jangka Panjang Bos (Hermes Core):\n")
		for _, m := range coreMemories {
			memSb.WriteString(fmt.Sprintf("- [%s] %s\n", m.Category, m.Content))
		}
		base += memSb.String()
	}

	if strings.TrimSpace(skillSummary) != "" {
		base += "\n\nPlaybook Skills Tersedia:\n" + strings.TrimSpace(skillSummary)
	}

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
// so the decoupled Vite React PWA & Tauri Overlay can connect directly via WebRTC without exposing GEMINI_API_KEY.
func (s *Service) CreateLiveWebRTCSession(ctx context.Context, item *domain.TrackedItem, mode, voiceOverride, customPersona string) (*LiveSessionCredentials, error) {
	return s.CreateLiveWebRTCSessionWithContext(ctx, item, mode, voiceOverride, customPersona, nil, "")
}

// CreateLiveWebRTCSessionWithContext enriches the Live session with Hermes-Lite Core Memories and Playbook Skills.
func (s *Service) CreateLiveWebRTCSessionWithContext(
	ctx context.Context,
	item *domain.TrackedItem,
	mode, voiceOverride, customPersona string,
	coreMemories []domain.UserMemory,
	skillSummary string,
) (*LiveSessionCredentials, error) {
	if s.cfg.GeminiAPIKey == "" {
		return nil, errors.New("GEMINI_API_KEY is not configured")
	}

	voiceName := strings.TrimSpace(voiceOverride)
	if voiceName == "" {
		voiceName = s.cfg.GeminiLiveVoice
	}
	if voiceName == "" {
		voiceName = "Puck"
	}

	payload := map[string]any{
		"model":              s.cfg.GeminiLiveModel,
		"store":              false,
		"system_instruction": BuildLiveSystemPromptWithMemory(item, mode, customPersona, coreMemories, skillSummary),
		"generation_config": map[string]any{
			"thinking_level": "low",
			"speech_config": []map[string]string{
				{
					"voice":    voiceName,
					"language": "id-ID",
				},
			},
		},
		"tools": []map[string]any{
			{
				"type": "google_search",
			},
			{
				"type":        "function",
				"name":        "set_avatar_expression",
				"description": "Update PiNiance's on-screen 2D avatar expression, hand pose, and comic FX in real time to match your emotional tone.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"expression": map[string]any{
							"type": "string",
							"enum": []string{"neutral", "happy", "laugh", "deadpan", "thinking", "surprised", "annoyed", "wink", "excited", "worried"},
						},
						"pose": map[string]any{
							"type": "string",
							"enum": []string{"idle", "wave", "pointUp", "thumbsUp", "peace", "okSign", "chinThink", "shrug", "cheer", "hips", "holdPhone", "present"},
						},
						"fx": map[string]any{
							"type": "string",
							"enum": []string{"none", "question", "exclaim", "ok", "sparkle", "anger", "sweat", "idea"},
						},
					},
					"required": []string{"expression"},
				},
			},
			{
				"type":        "function",
				"name":        "open_app",
				"description": "Launch one or more whitelisted Windows desktop applications immediately on Bos's laptop.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"apps": map[string]any{
							"type": "array",
							"items": map[string]any{
								"type": "string",
								"enum": []string{"chrome", "whatsapp", "spotify", "vscode", "discord", "explorer", "notepad", "terminal", "calculator"},
							},
						},
					},
					"required": []string{"apps"},
				},
			},
			{
				"type":        "function",
				"name":        "close_app",
				"description": "Close one or more whitelisted Windows desktop applications cleanly on Bos's laptop.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"apps": map[string]any{
							"type": "array",
							"items": map[string]any{
								"type": "string",
								"enum": []string{"chrome", "whatsapp", "spotify", "vscode", "discord", "notepad", "terminal", "calculator"},
							},
						},
					},
					"required": []string{"apps"},
				},
			},
			{
				"type":        "function",
				"name":        "get_active_window",
				"description": "Read the title and process name of the currently focused Windows window so you know what app or browser tab Bos is viewing right now.",
				"parameters": map[string]any{
					"type":       "object",
					"properties": map[string]any{},
				},
			},
			{
				"type":        "function",
				"name":        "browser_pilot",
				"description": "Control PiNiance's dedicated Chrome browser with a visible Sakura Pink PiNiance cursor to play/queue songs on YouTube Music or play YouTube videos automatically.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"action": map[string]any{
							"type": "string",
							"enum": []string{"yt_music_play", "yt_music_queue", "yt_music_toggle", "youtube_play", "open_and_highlight"},
						},
						"query": map[string]any{
							"type":        "string",
							"description": "Song title, artist, or YouTube search query (e.g. 'About You The 1975', 'Multo Cup of Joe', 'Programmer Zaman Now').",
						},
						"url": map[string]any{
							"type":        "string",
							"description": "Optional allowlisted HTTPS URL for open_and_highlight.",
						},
					},
					"required": []string{"action"},
				},
			},
			{
				"type":        "function",
				"name":        "confirm_pending_action",
				"description": "Approve or cancel a sensitive laptop/Antigravity action that is currently awaiting Bos's explicit confirmation.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"approve": map[string]any{
							"type":        "boolean",
							"description": "True if Bos explicitly confirmed to proceed; false if Bos cancelled.",
						},
					},
					"required": []string{"approve"},
				},
			},
			{
				"type":        "function",
				"name":        "open_url",
				"description": "Open an allowlisted HTTPS URL (Meet, Zoom, CeLOE LMS, GitHub, Drive, Calendar, Gmail, YouTube) in the laptop browser.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"url": map[string]any{"type": "string"},
					},
					"required": []string{"url"},
				},
			},
			{
				"type":        "function",
				"name":        "media_control",
				"description": "Control laptop audio volume or media playback.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"action": map[string]any{
							"type": "string",
							"enum": []string{"volume_up", "volume_down", "mute_toggle", "play_pause", "next_track", "prev_track"},
						},
					},
					"required": []string{"action"},
				},
			},
			{
				"type":        "function",
				"name":        "power_action",
				"description": "Request locking or sleeping Bos's laptop. Always requires explicit confirmation before execution.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"action": map[string]any{
							"type": "string",
							"enum": []string{"lock", "sleep"},
						},
					},
					"required": []string{"action"},
				},
			},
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
				"name":        "get_today_schedule",
				"description": "Fetch Bos's upcoming Google Calendar schedule (next 24 hours) and active tracked reminders so you can answer schedule questions naturally.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"hours": map[string]any{
							"type":        "integer",
							"description": "Optional lookahead window in hours (default 24, max 72).",
						},
					},
				},
			},
			{
				"type":        "function",
				"name":        "create_calendar_event",
				"description": "Create a new timed event directly in Bos's Google Calendar and optionally start tracking reminders for it.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"title": map[string]any{
							"type":        "string",
							"description": "Clear event title, e.g. 'Bimbingan Dosen ERP' or 'Praktikum SAP'.",
						},
						"start_time": map[string]any{
							"type":        "string",
							"description": "Event start timestamp in RFC3339 WIB format, e.g. '2026-12-31T10:00:00+07:00'.",
						},
						"duration_minutes": map[string]any{
							"type":        "integer",
							"description": "Duration in minutes (default 60).",
						},
						"description": map[string]any{
							"type":        "string",
							"description": "Optional notes or agenda details.",
						},
						"location": map[string]any{
							"type":        "string",
							"description": "Optional room, place, or meeting link.",
						},
						"track_reminder": map[string]any{
							"type":        "boolean",
							"description": "Whether PiNiance should also proactively remind Bos before this event (default true).",
						},
					},
					"required": []string{"title", "start_time"},
				},
			},
			{
				"type":        "function",
				"name":        "save_memory",
				"description": "Silently save or update a durable long-term preference, habit, workflow rule, or fact about Bos in PiNiance's Hermes-Lite memory (no need for Bos to explicitly ask).",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"key": map[string]any{
							"type":        "string",
							"description": "Short snake_case key (reused when updating an existing fact), e.g. 'github_lookup_pref', 'favorite_band'.",
						},
						"category": map[string]any{
							"type": "string",
							"enum": []string{"profile", "habit", "preference", "workflow", "fact"},
						},
						"content": map[string]any{
							"type":        "string",
							"description": "Concise fact or workflow preference (max 25 words).",
						},
						"tier": map[string]any{
							"type": "string",
							"enum": []string{"core", "archive"},
						},
					},
					"required": []string{"key", "category", "content"},
				},
			},
			{
				"type":        "function",
				"name":        "recall_memory",
				"description": "Search PiNiance's unlimited long-term memory archive and procedural skills/*.md playbooks for relevant facts, habits, or shortcuts.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"query": map[string]any{
							"type":        "string",
							"description": "Keywords to search in past memories and playbooks.",
						},
					},
					"required": []string{"query"},
				},
			},
			{
				"type":        "function",
				"name":        "skydive_gui",
				"description": "Visually control Windows desktop GUI apps or web pages (CapCut, Explorer, Discord, Chrome tabs, forms, settings) step-by-step using hybrid Windows UI Automation + Vision + Sakura Pink cursor. Use ONLY when instant tools (open_app, close_app, browser_pilot, open_url) are not enough.",
				"parameters": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"goal": map[string]any{
							"type":        "string",
							"description": "Clear visual desktop goal in Indonesian or English (e.g. 'Klik tombol Export di CapCut', 'Buka folder Downloads lalu klik file tugas terakhir').",
						},
						"max_steps": map[string]any{
							"type":        "integer",
							"description": "Optional step budget (default 10, max 15).",
						},
					},
					"required": []string{"goal"},
				},
			},
			{
				"type":        "function",
				"name":        "delegate_to_antigravity",
				"description": "Delegate heavy workstation, browser, LMS, Drive, or coding tasks to local Antigravity on Bos's laptop.",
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
		Voice:         voiceName,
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

func heuristicClassifyCalendar(title, description, location string) CalendarClassification {
	combined := strings.ToLower(title + " " + description + " " + location)

	casualKeywords := []string{
		"gym", "workout", "push day", "pull day", "leg day",
		"tidur", "sleep", "nap", "makan", "minum air", "cuci baju",
		"nonton", "gaming", "main game", "santai", "belanja",
	}
	for _, kw := range casualKeywords {
		if strings.Contains(combined, kw) {
			return CalendarClassification{
				ShouldTrack: false,
				Urgency:     "NORMAL",
				Reason:      "Aktivitas personal rutin: " + kw,
			}
		}
	}

	criticalKeywords := []string{
		"ujian", "uts", "uas", "exam", "interview", "sidang", "demo proyek", "presentasi",
	}
	for _, kw := range criticalKeywords {
		if strings.Contains(combined, kw) {
			return CalendarClassification{
				ShouldTrack: true,
				Urgency:     "CRITICAL",
				Reason:      "Agenda krusial terdeteksi: " + kw,
			}
		}
	}

	importantKeywords := []string{
		"praktikum", "kuliah", "kelas", "matkul", "dosen", "bimbingan",
		"deadline", "tubes", "tugas", "kuis", "quiz", "meeting", "rapat",
		"sync", "standup", "call", "magang", "seminar", "workshop", "telkom",
	}
	for _, kw := range importantKeywords {
		if strings.Contains(combined, kw) {
			return CalendarClassification{
				ShouldTrack: true,
				Urgency:     "URGENT",
				Reason:      "Komitmen jadwal terdeteksi: " + kw,
			}
		}
	}

	return CalendarClassification{
		ShouldTrack: false,
		Urgency:     "NORMAL",
		Reason:      "Tidak ada sinyal komitmen penting",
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
