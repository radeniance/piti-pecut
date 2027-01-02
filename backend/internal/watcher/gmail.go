package watcher

import (
	"context"
	"encoding/base64"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
	"google.golang.org/api/gmail/v1"
	"google.golang.org/api/option"
)

// ShouldSkipEmail runs deterministic Go pre-filtering to drop Promotions, Social, and Newsletters
// before spending any Gemini API quota. Monitoring/deployment alerts are exempted.
func ShouldSkipEmail(labelIDs []string, from, subject string, hasListUnsubscribe bool) bool {
	lowerFrom := strings.ToLower(from)
	lowerSubj := strings.ToLower(subject)

	// Allow critical infra/deployment alerts even if sent from automated addresses.
	criticalAlertSenders := []string{"vercel.com", "github.com", "supabase.io", "cloudflare.com", "railway.app"}
	for _, s := range criticalAlertSenders {
		if strings.Contains(lowerFrom, s) && (strings.Contains(lowerSubj, "fail") || strings.Contains(lowerSubj, "error") || strings.Contains(lowerSubj, "alert")) {
			return false
		}
	}

	for _, lbl := range labelIDs {
		switch lbl {
		case "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "SPAM", "TRASH":
			return true
		}
	}

	if hasListUnsubscribe {
		return true
	}

	if strings.Contains(lowerFrom, "noreply") || strings.Contains(lowerFrom, "no-reply") || strings.Contains(lowerFrom, "newsletter") {
		return true
	}

	return false
}

// GmailWatcher polls Primary unread Gmail messages, filters noise, and classifies urgency via Gemini.
// Tracks evaluated message IDs in memory so each email is classified at most once (zero repeated RPD burn).
type GmailWatcher struct {
	auth      *googleauth.Manager
	store     db.Store
	aiSvc     *ai.Service
	logger    *slog.Logger
	mu        sync.Mutex
	evaluated map[string]time.Time
}

func NewGmailWatcher(auth *googleauth.Manager, store db.Store, aiSvc *ai.Service, logger *slog.Logger) *GmailWatcher {
	return &GmailWatcher{
		auth:      auth,
		store:     store,
		aiSvc:     aiSvc,
		logger:    logger,
		evaluated: make(map[string]time.Time),
	}
}

// shouldEvaluate returns true only the first time a Gmail message ID is seen within 48 hours.
func (w *GmailWatcher) shouldEvaluate(msgID string, now time.Time) bool {
	if msgID == "" {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.evaluated == nil {
		w.evaluated = make(map[string]time.Time)
	}
	// Prune stale entries (>48h) lazily so map stays tiny.
	if len(w.evaluated) > 300 {
		for k, ts := range w.evaluated {
			if now.Sub(ts) > 48*time.Hour {
				delete(w.evaluated, k)
			}
		}
	}
	if seenAt, ok := w.evaluated[msgID]; ok && now.Sub(seenAt) < 48*time.Hour {
		return false
	}
	w.evaluated[msgID] = now
	return true
}

func (w *GmailWatcher) PollOnce(ctx context.Context) (int, error) {
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return 0, err
	}

	srv, err := gmail.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return 0, fmt.Errorf("create gmail service: %w", err)
	}

	listResp, err := srv.Users.Messages.List("me").
		Q("is:unread newer_than:1d -category:promotions -category:social").
		MaxResults(15).
		Do()
	if err != nil {
		return 0, fmt.Errorf("list gmail messages: %w", err)
	}

	tracked := 0
	now := time.Now()
	for _, m := range listResp.Messages {
		if !w.shouldEvaluate(m.Id, now) {
			continue
		}
		msg, err := srv.Users.Messages.Get("me", m.Id).
			Format("metadata").
			MetadataHeaders("From", "Subject", "List-Unsubscribe", "Date").
			Do()
		if err != nil {
			continue
		}

		from, subject, hasUnsub := extractGmailHeaders(msg.Payload)
		if ShouldSkipEmail(msg.LabelIds, from, subject, hasUnsub) {
			continue
		}

		verdict, err := w.aiSvc.ClassifyEmail(ctx, from, subject, msg.Snippet)
		if err != nil {
			w.logger.Warn("gmail classify error (used heuristic fallback)", "msg_id", m.Id, "err", err)
		}

		if verdict.Urgency == "NORMAL" {
			continue
		}

		tier := domain.Tier2Urgent
		if verdict.Urgency == "CRITICAL" {
			tier = domain.Tier3Critical
		}

		item := domain.TrackedItem{
			Source:      domain.SourceGmail,
			ExternalID:  "gmail:" + msg.Id,
			ThreadID:    msg.ThreadId,
			Title:       subject,
			Summary:     verdict.Summary,
			SenderEmail: extractEmailAddress(from),
			Tier:        tier,
			IsEmergency: strings.Contains(strings.ToUpper(subject), "[EMERGENCY]"),
			Status:      domain.StatusPending,
			NextNotifAt: time.Now(),
		}

		saved, inserted, err := w.store.UpsertTrackedItem(ctx, item)
		if err != nil {
			w.logger.Warn("gmail upsert failed", "msg_id", m.Id, "err", err)
			continue
		}
		tracked++
		if inserted {
			id := saved.ID
			_ = w.store.AppendLog(ctx, &id, "GMAIL_URGENT_TRACKED", map[string]any{
				"from":    saved.SenderEmail,
				"subject": saved.Title,
				"urgency": verdict.Urgency,
				"reason":  verdict.Reason,
			})
		}
	}

	return tracked, nil
}

// SendConfirmedReply sends a Gmail reply strictly after explicit user confirmation.
func (w *GmailWatcher) SendConfirmedReply(ctx context.Context, draft domain.DraftReply) (string, error) {
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return "", err
	}
	srv, err := gmail.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return "", err
	}

	rawMsg := buildRFC2822Reply(draft.RecipientEmail, draft.Subject, draft.DraftBody)
	sent, err := srv.Users.Messages.Send("me", &gmail.Message{
		ThreadId: draft.ThreadID,
		Raw:      base64.URLEncoding.EncodeToString([]byte(rawMsg)),
	}).Do()
	if err != nil {
		return "", fmt.Errorf("gmail messages.send: %w", err)
	}
	return sent.Id, nil
}

// SaveGmailDraft stores the drafted reply inside the user's Gmail Drafts without sending.
func (w *GmailWatcher) SaveGmailDraft(ctx context.Context, draft domain.DraftReply) (string, error) {
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return "", err
	}
	srv, err := gmail.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return "", err
	}

	rawMsg := buildRFC2822Reply(draft.RecipientEmail, draft.Subject, draft.DraftBody)
	created, err := srv.Users.Drafts.Create("me", &gmail.Draft{
		Message: &gmail.Message{
			ThreadId: draft.ThreadID,
			Raw:      base64.URLEncoding.EncodeToString([]byte(rawMsg)),
		},
	}).Do()
	if err != nil {
		return "", fmt.Errorf("gmail drafts.create: %w", err)
	}
	return created.Id, nil
}

func extractGmailHeaders(payload *gmail.MessagePart) (from, subject string, hasUnsub bool) {
	if payload == nil {
		return "", "", false
	}
	for _, h := range payload.Headers {
		switch strings.ToLower(h.Name) {
		case "from":
			from = h.Value
		case "subject":
			subject = h.Value
		case "list-unsubscribe":
			if strings.TrimSpace(h.Value) != "" {
				hasUnsub = true
			}
		}
	}
	return from, subject, hasUnsub
}

func extractEmailAddress(fromHeader string) string {
	start := strings.Index(fromHeader, "<")
	end := strings.Index(fromHeader, ">")
	if start >= 0 && end > start {
		return strings.TrimSpace(fromHeader[start+1 : end])
	}
	return strings.TrimSpace(fromHeader)
}

func buildRFC2822Reply(to, subject, body string) string {
	subj := strings.TrimSpace(subject)
	if !strings.HasPrefix(strings.ToLower(subj), "re:") {
		subj = "Re: " + subj
	}
	return fmt.Sprintf("To: %s\r\nSubject: %s\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\n%s", to, subj, body)
}
