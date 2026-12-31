package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
)

// TelegramBot handles outbound inline-button escalation alerts and inbound owner commands/callbacks.
type TelegramBot struct {
	cfg        *config.Config
	store      db.Store
	engine     *escalation.Engine
	httpClient *http.Client
	logger     *slog.Logger
	offset     int64
}

func NewTelegramBot(cfg *config.Config, store db.Store, logger *slog.Logger) *TelegramBot {
	return &TelegramBot{
		cfg:        cfg,
		store:      store,
		httpClient: &http.Client{Timeout: 35 * time.Second},
		logger:     logger,
	}
}

func (b *TelegramBot) AttachEngine(engine *escalation.Engine) {
	b.engine = engine
}

func (b *TelegramBot) Enabled() bool {
	return b.cfg.HasTelegram()
}

// SendEscalationAlert dispatches a formatted Telegram alert with inline action buttons.
func (b *TelegramBot) SendEscalationAlert(ctx context.Context, item domain.TrackedItem, notifNumber, maxNotif int) error {
	if !b.Enabled() {
		b.logger.Info("telegram unconfigured; logged alert",
			"item_id", item.ID, "title", item.Title, "notif", fmt.Sprintf("%d/%d", notifNumber, maxNotif))
		return nil
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("⚡ *PiNiance Pecut (%d/%d)* — Tier %d\n", notifNumber, maxNotif, item.Tier))
	sb.WriteString(fmt.Sprintf("*%s*\n", escapeMarkdown(item.Title)))
	if item.Summary != "" {
		sb.WriteString(fmt.Sprintf("%s\n", escapeMarkdown(truncate(item.Summary, 220))))
	}
	if item.EventTime != nil {
		sb.WriteString(fmt.Sprintf("🕒 %s\n", item.EventTime.In(b.cfg.Location).Format("15:04 WIB (02 Jan)")))
	}
	if item.SenderEmail != "" {
		sb.WriteString(fmt.Sprintf("✉️ Dari: %s\n", escapeMarkdown(item.SenderEmail)))
	}
	if notifNumber == maxNotif {
		sb.WriteString("\n⚠️ _Notif terakhir! Kalau nggak dikonfirm, PiNiance bakal nelpon HP kamu._")
	}

	frontOrigin := strings.TrimRight(b.cfg.FrontendOrigin, "/")
	pubBase := strings.TrimRight(b.cfg.PublicBaseURL, "/")
	voiceURL := ""
	if strings.HasPrefix(frontOrigin, "https://") && strings.HasPrefix(pubBase, "https://") && frontOrigin != pubBase {
		voiceURL = fmt.Sprintf("%s/?tab=voice&item=%d&api=%s", frontOrigin, item.ID, pubBase)
	} else if strings.HasPrefix(pubBase, "https://") {
		voiceURL = fmt.Sprintf("%s/?tab=voice&item=%d", pubBase, item.ID)
	} else if strings.HasPrefix(frontOrigin, "https://") {
		voiceURL = fmt.Sprintf("%s/?tab=voice&item=%d", frontOrigin, item.ID)
	}

	rows := [][]map[string]string{
		{
			{"text": "✅ OK, Liat", "callback_data": fmt.Sprintf("act:confirm:%d", item.ID)},
			{"text": "🏃 OTW", "callback_data": fmt.Sprintf("act:otw:%d", item.ID)},
		},
		{
			{"text": "⏰ Snooze 10m", "callback_data": fmt.Sprintf("act:snooze:%d", item.ID)},
			{"text": "❌ Skip", "callback_data": fmt.Sprintf("act:decline:%d", item.ID)},
		},
	}
	if voiceURL != "" {
		rows = append(rows, []map[string]string{
			{"text": "🎙️ Live Voice PiNiance (Rp0)", "url": voiceURL},
		})
	}

	keyboard := map[string]any{
		"inline_keyboard": rows,
	}

	return b.sendMessage(ctx, b.cfg.TelegramOwnerChatID, sb.String(), keyboard)
}

// SendText sends a plain status notification to the owner's Telegram chat.
func (b *TelegramBot) SendText(ctx context.Context, text string) error {
	if !b.Enabled() {
		b.logger.Info("telegram unconfigured; text skipped", "text", text)
		return nil
	}
	return b.sendMessage(ctx, b.cfg.TelegramOwnerChatID, text, nil)
}

// StartPolling runs long-polling against Telegram getUpdates until ctx is cancelled.
func (b *TelegramBot) StartPolling(ctx context.Context) {
	if !b.Enabled() {
		b.logger.Info("telegram polling skipped (TELEGRAM_BOT_TOKEN or TELEGRAM_OWNER_CHAT_ID not set)")
		return
	}

	b.logger.Info("telegram bot long-polling started", "owner_chat_id", b.cfg.TelegramOwnerChatID)
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		updates, err := b.getUpdates(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			b.logger.Warn("telegram getUpdates error", "err", err)
			time.Sleep(3 * time.Second)
			continue
		}

		for _, u := range updates {
			if u.UpdateID >= b.offset {
				b.offset = u.UpdateID + 1
			}
			b.handleUpdate(ctx, u)
		}
	}
}

func (b *TelegramBot) handleUpdate(ctx context.Context, u tgUpdate) {
	// Strict owner whitelist: ignore any messages or callbacks from unauthorized chat IDs.
	if u.CallbackQuery != nil {
		if u.CallbackQuery.Message == nil || u.CallbackQuery.Message.Chat.ID != b.cfg.TelegramOwnerChatID {
			return
		}
		b.handleCallback(ctx, u.CallbackQuery)
		return
	}

	if u.Message == nil || u.Message.Chat.ID != b.cfg.TelegramOwnerChatID {
		return
	}

	text := strings.TrimSpace(u.Message.Text)
	if text == "" && u.Message.Voice != nil {
		_ = b.SendText(ctx, "🎙️ Voice note diterima! Untuk percakapan real-time & draft balasan otomatis, klik tombol Live Voice PiNiance di notif atau buka PWA Dashboard.")
		return
	}

	switch {
	case strings.HasPrefix(text, "/start"), strings.HasPrefix(text, "/status"):
		settings, _ := b.store.GetSettings(ctx)
		items, _ := b.store.ListTrackedItems(ctx, 5)
		muteTxt := "ARMED"
		if settings.IsMuted {
			muteTxt = "MUTED (Kill Switch ON)"
		}
		laptopTxt := "OFFLINE"
		if settings.LaptopOnline {
			laptopTxt = "ONLINE"
		}
		msg := fmt.Sprintf("🤖 *PiNiance Brain Status*\n• Presence: `%s`\n• Kill Switch: `%s`\n• Laptop Agent: `%s`\n• Quiet Hours: `%s - %s WIB`\n• Tracked Items: `%d`",
			settings.PresenceState, muteTxt, laptopTxt, settings.QuietHoursStart, settings.QuietHoursEnd, len(items))
		_ = b.SendText(ctx, msg)

	case strings.HasPrefix(text, "/mute"):
		_, _ = b.store.SetMuted(ctx, true)
		_ = b.store.AppendLog(ctx, nil, "KILL_SWITCH_MUTED", map[string]any{"via": "telegram"})
		_ = b.SendText(ctx, "🔇 Kill Switch AKTIF. Semua notifikasi & telpon Twilio ditahan sampai kamu kirim /unmute.")

	case strings.HasPrefix(text, "/unmute"):
		_, _ = b.store.SetMuted(ctx, false)
		_ = b.store.AppendLog(ctx, nil, "KILL_SWITCH_ARMED", map[string]any{"via": "telegram"})
		_ = b.SendText(ctx, "🔔 PiNiance kembali ARMED dan memantau jadwal kamu.")

	case strings.HasPrefix(text, "/mobile"):
		frontOrigin := strings.TrimRight(b.cfg.FrontendOrigin, "/")
		pubBase := strings.TrimRight(b.cfg.PublicBaseURL, "/")
		if strings.HasPrefix(pubBase, "https://") {
			liveURL := pubBase + "/?tab=voice"
			if strings.HasPrefix(frontOrigin, "https://") && frontOrigin != pubBase {
				liveURL = fmt.Sprintf("%s/?tab=voice&api=%s", frontOrigin, pubBase)
			}
			_ = b.SendText(ctx, fmt.Sprintf("📱 *PiNiance Mobile PWA (Live HTTPS)*\nTap link ini di HP (API Secret tetap tersimpan otomatis):\n%s", liveURL))
		} else {
			_ = b.SendText(ctx, "📱 Tunnel HTTPS belum aktif. Jalankan `.\\scripts\\start-piniance.ps1 -Tunnel` di laptop biar bisa buka Live Voice PWA dari HP di luar rumah!")
		}

	case strings.HasPrefix(text, "/home"):
		if b.engine != nil {
			meeting, _ := b.engine.HandleUserArrivedHome(ctx)
			if meeting != nil {
				_ = b.SendText(ctx, fmt.Sprintf("🏠 Welcome back! Status -> HOME. Link meeting dikirim ke Laptop Agent: %s", meeting.MeetingURL))
			} else {
				_ = b.SendText(ctx, "🏠 Status -> HOME. Belum ada meeting aktif dengan link Meet.")
			}
		}
	}
}

func (b *TelegramBot) handleCallback(ctx context.Context, cq *tgCallbackQuery) {
	parts := strings.Split(cq.Data, ":")
	if len(parts) != 3 || parts[0] != "act" {
		b.answerCallback(ctx, cq.ID, "Aksi tidak dikenali")
		return
	}

	action := parts[1]
	itemID, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil || b.engine == nil {
		b.answerCallback(ctx, cq.ID, "Item tidak valid")
		return
	}

	item, err := b.engine.HandleUserAction(ctx, itemID, action, time.Now())
	if err != nil {
		b.answerCallback(ctx, cq.ID, "Gagal update: "+err.Error())
		return
	}

	replyText := fmt.Sprintf("Sip! \"%s\" -> %s", item.Title, item.Status)
	b.answerCallback(ctx, cq.ID, replyText)
	_ = b.SendText(ctx, "✅ "+replyText)
}

func (b *TelegramBot) sendMessage(ctx context.Context, chatID int64, text string, replyMarkup any) error {
	payload := map[string]any{
		"chat_id":    chatID,
		"text":       text,
		"parse_mode": "Markdown",
	}
	if replyMarkup != nil {
		payload["reply_markup"] = replyMarkup
	}
	return b.callAPI(ctx, "sendMessage", payload, nil)
}

func (b *TelegramBot) answerCallback(ctx context.Context, callbackID, text string) {
	_ = b.callAPI(ctx, "answerCallbackQuery", map[string]any{
		"callback_query_id": callbackID,
		"text":              text,
	}, nil)
}

func (b *TelegramBot) getUpdates(ctx context.Context) ([]tgUpdate, error) {
	var resp struct {
		OK     bool       `json:"ok"`
		Result []tgUpdate `json:"result"`
	}
	err := b.callAPI(ctx, "getUpdates", map[string]any{
		"offset":  b.offset,
		"timeout": 25,
	}, &resp)
	if err != nil {
		return nil, err
	}
	return resp.Result, nil
}

func (b *TelegramBot) callAPI(ctx context.Context, method string, body any, dest any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	endpoint := fmt.Sprintf("https://api.telegram.org/bot%s/%s", b.cfg.TelegramBotToken, method)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := b.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBytes, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("telegram %s HTTP %d: %s", method, resp.StatusCode, string(respBytes))
	}
	if dest != nil {
		return json.Unmarshal(respBytes, dest)
	}
	return nil
}

type tgUpdate struct {
	UpdateID      int64            `json:"update_id"`
	Message       *tgMessage       `json:"message"`
	CallbackQuery *tgCallbackQuery `json:"callback_query"`
}

type tgMessage struct {
	MessageID int64 `json:"message_id"`
	Chat      struct {
		ID int64 `json:"id"`
	} `json:"chat"`
	Text  string `json:"text"`
	Voice *struct {
		FileID   string `json:"file_id"`
		Duration int    `json:"duration"`
	} `json:"voice"`
}

type tgCallbackQuery struct {
	ID      string     `json:"id"`
	Data    string     `json:"data"`
	Message *tgMessage `json:"message"`
}

func escapeMarkdown(s string) string {
	replacer := strings.NewReplacer("_", "\\_", "*", "\\*", "`", "'", "[", "(")
	return replacer.Replace(s)
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}
