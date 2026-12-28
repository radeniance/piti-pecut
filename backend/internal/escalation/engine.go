package escalation

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

// Notifier dispatches escalation notifications (Telegram Bot in MVP).
type Notifier interface {
	SendEscalationAlert(ctx context.Context, item domain.TrackedItem, notifNumber, maxNotif int) error
	SendText(ctx context.Context, text string) error
}

// Caller triggers outbound PSTN persuasive voice calls (Twilio + Gemini Live).
type Caller interface {
	PlacePersuasionCall(ctx context.Context, item domain.TrackedItem) (callSID string, err error)
}

// Broadcaster notifies connected PWA / Laptop Agent WebSocket clients of real-time state events.
type Broadcaster interface {
	BroadcastEvent(eventType string, payload any)
}

// Engine executes the 3-Tier Escalation state machine and safety guardrails.
type Engine struct {
	store       db.Store
	notifier    Notifier
	caller      Caller
	broadcaster Broadcaster
	loc         *time.Location
	logger      *slog.Logger
}

func NewEngine(store db.Store, notifier Notifier, caller Caller, broadcaster Broadcaster, loc *time.Location, logger *slog.Logger) *Engine {
	if loc == nil {
		loc = time.FixedZone("WIB", 7*3600)
	}
	return &Engine{
		store:       store,
		notifier:    notifier,
		caller:      caller,
		broadcaster: broadcaster,
		loc:         loc,
		logger:      logger,
	}
}

// IsQuietHours returns true when t (converted to loc) falls inside [startHHMM, endHHMM).
// Correctly handles overnight windows such as 23:00 - 06:00.
func IsQuietHours(t time.Time, startHHMM, endHHMM string, loc *time.Location) bool {
	startMin, ok1 := parseHHMM(startHHMM)
	endMin, ok2 := parseHHMM(endHHMM)
	if !ok1 || !ok2 {
		return false
	}
	local := t.In(loc)
	nowMin := local.Hour()*60 + local.Minute()
	if startMin == endMin {
		return false
	}
	if startMin < endMin {
		return nowMin >= startMin && nowMin < endMin
	}
	// Overnight wrap (e.g., 23:00 -> 06:00)
	return nowMin >= startMin || nowMin < endMin
}

// NextQuietHoursEnd returns the next timestamp at which Quiet Hours end in loc.
func NextQuietHoursEnd(t time.Time, endHHMM string, loc *time.Location) time.Time {
	endMin, ok := parseHHMM(endHHMM)
	if !ok {
		return t.Add(30 * time.Minute)
	}
	local := t.In(loc)
	target := time.Date(local.Year(), local.Month(), local.Day(), endMin/60, endMin%60, 0, 0, loc)
	if !target.After(local) {
		target = target.Add(24 * time.Hour)
	}
	return target
}

// ProcessDue evaluates every due PENDING/NOTIFYING item against the 3-tier rules & guardrails.
func (e *Engine) ProcessDue(ctx context.Context, now time.Time) (int, error) {
	settings, err := e.store.GetSettings(ctx)
	if err != nil {
		return 0, fmt.Errorf("load settings: %w", err)
	}
	if settings.IsMuted {
		return 0, nil
	}

	dueItems, err := e.store.ListDueItems(ctx, now)
	if err != nil {
		return 0, fmt.Errorf("list due items: %w", err)
	}

	processed := 0
	for _, item := range dueItems {
		if err := e.processItem(ctx, item, settings, now); err != nil {
			e.logger.Error("process escalation item failed", "item_id", item.ID, "err", err)
			continue
		}
		processed++
	}
	return processed, nil
}

func (e *Engine) processItem(ctx context.Context, item domain.TrackedItem, settings domain.UserSettings, now time.Time) error {
	// Expire calendar meetings that have already passed by more than 15 minutes.
	if item.EventTime != nil && now.After(item.EventTime.Add(15*time.Minute)) {
		item.Status = domain.StatusExpired
		if err := e.store.UpdateTrackedItem(ctx, item); err != nil {
			return err
		}
		id := item.ID
		_ = e.store.AppendLog(ctx, &id, "ITEM_EXPIRED", map[string]any{"title": item.Title})
		e.emit("item_updated", item)
		return nil
	}

	maxNotifs := item.Tier.MaxNotifications()

	// Phase 1: Notification ladder (Tier 1: 3x 10m, Tier 2: 3x 5m, Tier 3: 1x 5m)
	if item.NotifCount < maxNotifs {
		nextCount := item.NotifCount + 1
		if e.notifier != nil {
			if err := e.notifier.SendEscalationAlert(ctx, item, nextCount, maxNotifs); err != nil {
				return fmt.Errorf("send notification #%d: %w", nextCount, err)
			}
		}

		item.NotifCount = nextCount
		item.Status = domain.StatusNotifying
		item.NextNotifAt = now.Add(item.Tier.NotifyInterval())
		if err := e.store.UpdateTrackedItem(ctx, item); err != nil {
			return err
		}

		id := item.ID
		_ = e.store.AppendLog(ctx, &id, "NOTIF_SENT", map[string]any{
			"tier":        item.Tier,
			"notif_count": item.NotifCount,
			"max_notifs":  maxNotifs,
			"next_at":     item.NextNotifAt,
		})
		e.emit("item_updated", item)
		return nil
	}

	// Phase 2: Escalate to PSTN Persuasion Call (with strict safety guardrails)
	if item.CallAnswered || item.CallAttempts >= 2 {
		// Hard cap: max 1 answered call, or max 1 unanswered retry after 3m -> stop dialing.
		item.Status = domain.StatusEscalatedCall
		if err := e.store.UpdateTrackedItem(ctx, item); err != nil {
			return err
		}
		return nil
	}

	if !item.IsEmergency && IsQuietHours(now, settings.QuietHoursStart, settings.QuietHoursEnd, e.loc) {
		item.NextNotifAt = NextQuietHoursEnd(now, settings.QuietHoursEnd, e.loc)
		if err := e.store.UpdateTrackedItem(ctx, item); err != nil {
			return err
		}
		id := item.ID
		_ = e.store.AppendLog(ctx, &id, "CALL_HELD_QUIET_HOURS", map[string]any{
			"held_until": item.NextNotifAt,
		})
		e.emit("item_updated", item)
		return nil
	}

	var callSID string
	if e.caller != nil {
		sid, err := e.caller.PlacePersuasionCall(ctx, item)
		if err != nil {
			return fmt.Errorf("place persuasion call: %w", err)
		}
		callSID = sid
	} else {
		callSID = "mock-call-phase1a"
	}

	callTime := now
	item.CallAttempts++
	item.LastCallAt = &callTime
	item.Status = domain.StatusEscalatedCall
	if err := e.store.UpdateTrackedItem(ctx, item); err != nil {
		return err
	}

	id := item.ID
	_ = e.store.AppendLog(ctx, &id, "ESCALATED_CALL_TRIGGERED", map[string]any{
		"call_sid":      callSID,
		"call_attempts": item.CallAttempts,
		"tier":          item.Tier,
	})
	e.emit("call_escalated", map[string]any{
		"item":     item,
		"call_sid": callSID,
	})
	return nil
}

// HandleCallStatusWebhook handles Twilio call completion status (answered vs no-answer retry cap).
func (e *Engine) HandleCallStatusWebhook(ctx context.Context, itemID int64, callStatus string, now time.Time) error {
	item, err := e.store.GetTrackedItem(ctx, itemID)
	if err != nil || item == nil {
		return err
	}

	lower := strings.ToLower(callStatus)
	if lower == "in-progress" || lower == "completed" {
		item.CallAnswered = true
		if err := e.store.UpdateTrackedItem(ctx, *item); err != nil {
			return err
		}
		id := item.ID
		_ = e.store.AppendLog(ctx, &id, "CALL_ANSWERED", map[string]any{"status": callStatus})
		return nil
	}

	// Retry once after 3 minutes if unanswered/busy and below the hard cap of 2 total attempts.
	if (lower == "no-answer" || lower == "busy" || lower == "failed") && !item.CallAnswered && item.CallAttempts < 2 {
		item.Status = domain.StatusNotifying
		item.NextNotifAt = now.Add(3 * time.Minute)
		if err := e.store.UpdateTrackedItem(ctx, *item); err != nil {
			return err
		}
		id := item.ID
		_ = e.store.AppendLog(ctx, &id, "CALL_RETRY_SCHEDULED", map[string]any{
			"status":   callStatus,
			"retry_at": item.NextNotifAt,
		})
	}
	return nil
}

// HandleUserAction resolves an item based on Telegram inline buttons, PWA buttons, or Gemini Live tool calls.
func (e *Engine) HandleUserAction(ctx context.Context, itemID int64, action string, now time.Time) (*domain.TrackedItem, error) {
	item, err := e.store.GetTrackedItem(ctx, itemID)
	if err != nil || item == nil {
		return nil, fmt.Errorf("tracked item %d not found", itemID)
	}

	switch strings.ToLower(action) {
	case "confirm":
		item.Status = domain.StatusConfirmed
	case "otw":
		item.Status = domain.StatusOTW
		settings, _ := e.store.UpdatePresence(ctx, domain.PresenceOTW)
		e.emit("settings_updated", settings)
	case "snooze":
		item.Status = domain.StatusNotifying
		item.NextNotifAt = now.Add(10 * time.Minute)
	case "decline", "skip":
		item.Status = domain.StatusDeclined
	default:
		return nil, fmt.Errorf("unsupported action: %s", action)
	}

	if err := e.store.UpdateTrackedItem(ctx, *item); err != nil {
		return nil, err
	}

	id := item.ID
	_ = e.store.AppendLog(ctx, &id, "USER_ACTION_"+strings.ToUpper(action), map[string]any{
		"status": item.Status,
	})
	e.emit("item_updated", item)
	return item, nil
}

// HandleUserArrivedHome handles "Oy PiNiance, dah nyampe!" (OTW -> HOME) and returns any active meeting URL to open.
func (e *Engine) HandleUserArrivedHome(ctx context.Context) (*domain.TrackedItem, error) {
	settings, err := e.store.UpdatePresence(ctx, domain.PresenceHome)
	if err != nil {
		return nil, err
	}
	e.emit("settings_updated", settings)

	meeting, err := e.store.FindActiveMeetingForHome(ctx)
	if err != nil {
		return nil, err
	}

	if meeting != nil {
		id := meeting.ID
		_ = e.store.AppendLog(ctx, &id, "HOME_ARRIVAL_OPEN_MEET", map[string]any{
			"title":       meeting.Title,
			"meeting_url": meeting.MeetingURL,
		})
		e.emit("open_meeting_url", map[string]any{
			"item_id":     meeting.ID,
			"title":       meeting.Title,
			"meeting_url": meeting.MeetingURL,
		})
	} else {
		_ = e.store.AppendLog(ctx, nil, "HOME_ARRIVAL_NO_MEET", map[string]any{})
	}
	return meeting, nil
}

func (e *Engine) emit(eventType string, payload any) {
	if e.broadcaster != nil {
		e.broadcaster.BroadcastEvent(eventType, payload)
	}
}

func parseHHMM(s string) (int, bool) {
	hStr, mStr, ok := strings.Cut(strings.TrimSpace(s), ":")
	if !ok {
		return 0, false
	}
	h, err1 := strconv.Atoi(hStr)
	m, err2 := strconv.Atoi(mStr)
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}
