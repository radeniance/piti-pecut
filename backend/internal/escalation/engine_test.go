package escalation

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

type spyNotifier struct {
	alerts []int
}

func (s *spyNotifier) SendEscalationAlert(_ context.Context, _ domain.TrackedItem, notifNumber, _ int) error {
	s.alerts = append(s.alerts, notifNumber)
	return nil
}
func (s *spyNotifier) SendText(_ context.Context, _ string) error { return nil }

type spyCaller struct {
	calls int
}

func (s *spyCaller) PlacePersuasionCall(_ context.Context, _ domain.TrackedItem) (string, error) {
	s.calls++
	return "CA-TEST-123", nil
}

type spyBroadcaster struct {
	events []string
}

func (s *spyBroadcaster) BroadcastEvent(eventType string, _ any) {
	s.events = append(s.events, eventType)
}

func testWIB() *time.Location {
	return time.FixedZone("WIB", 7*3600)
}

func TestTier1Escalation_ThreeNotifsEvery10mThenCall(t *testing.T) {
	ctx := context.Background()
	store := db.NewMemoryStore()
	notifier := &spyNotifier{}
	caller := &spyCaller{}
	bc := &spyBroadcaster{}
	engine := NewEngine(store, notifier, caller, bc, testWIB(), slog.New(slog.NewTextHandler(io.Discard, nil)))

	base := time.Date(2026, 12, 28, 16, 0, 0, 0, testWIB())
	evTime := base.Add(60 * time.Minute)
	item, _, err := store.UpsertTrackedItem(ctx, domain.TrackedItem{
		Source:      domain.SourceCalendar,
		ExternalID:  "gcal:tier1",
		Title:       "[PECUT] Sync ERP",
		MeetingURL:  "https://meet.google.com/erp-sync",
		EventTime:   &evTime,
		Tier:        domain.Tier1Scheduled,
		NextNotifAt: base,
	})
	if err != nil {
		t.Fatal(err)
	}

	// H-60, H-50, H-40 -> 3 notifications, 0 calls
	for i, offset := range []time.Duration{0, 10 * time.Minute, 20 * time.Minute} {
		if _, err := engine.ProcessDue(ctx, base.Add(offset)); err != nil {
			t.Fatal(err)
		}
		if len(notifier.alerts) != i+1 || caller.calls != 0 {
			t.Fatalf("step %d: expected %d alerts and 0 calls, got %d alerts / %d calls", i+1, i+1, len(notifier.alerts), caller.calls)
		}
	}

	// H-30 -> 4th tick triggers outbound call
	if _, err := engine.ProcessDue(ctx, base.Add(30*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if caller.calls != 1 {
		t.Fatalf("expected 1 call at H-30, got %d", caller.calls)
	}

	updated, _ := store.GetTrackedItem(ctx, item.ID)
	if updated.Status != domain.StatusEscalatedCall || updated.CallAttempts != 1 {
		t.Fatalf("unexpected final item state: %+v", updated)
	}
}

func TestTier3Critical_FastTrack1NotifThenCallAfter5m(t *testing.T) {
	ctx := context.Background()
	store := db.NewMemoryStore()
	notifier := &spyNotifier{}
	caller := &spyCaller{}
	engine := NewEngine(store, notifier, caller, nil, testWIB(), slog.New(slog.NewTextHandler(io.Discard, nil)))

	base := time.Date(2026, 12, 28, 16, 0, 0, 0, testWIB())
	_, _, _ = store.UpsertTrackedItem(ctx, domain.TrackedItem{
		Source:      domain.SourceGmail,
		ExternalID:  "gmail:crit1",
		Title:       "Vercel Build Failed",
		Tier:        domain.Tier3Critical,
		NextNotifAt: base,
	})

	// 0m -> 1st (and only) alert
	_, _ = engine.ProcessDue(ctx, base)
	if len(notifier.alerts) != 1 || caller.calls != 0 {
		t.Fatalf("expected 1 alert and 0 calls, got %d/%d", len(notifier.alerts), caller.calls)
	}

	// +4m -> still waiting
	_, _ = engine.ProcessDue(ctx, base.Add(4*time.Minute))
	if caller.calls != 0 {
		t.Fatalf("should not call before 5m elapsed")
	}

	// +5m -> immediate call!
	_, _ = engine.ProcessDue(ctx, base.Add(5*time.Minute))
	if caller.calls != 1 {
		t.Fatalf("expected immediate call at +5m, got %d", caller.calls)
	}
}

func TestQuietHoursAndEmergencyBypass(t *testing.T) {
	loc := testWIB()
	if !IsQuietHours(time.Date(2026, 12, 28, 23, 30, 0, 0, loc), "23:00", "06:00", loc) {
		t.Fatal("23:30 WIB must be inside quiet hours")
	}
	if !IsQuietHours(time.Date(2026, 12, 29, 3, 0, 0, 0, loc), "23:00", "06:00", loc) {
		t.Fatal("03:00 WIB must be inside quiet hours")
	}
	if IsQuietHours(time.Date(2026, 12, 29, 6, 0, 0, 0, loc), "23:00", "06:00", loc) {
		t.Fatal("06:00 WIB must be outside quiet hours")
	}

	ctx := context.Background()
	store := db.NewMemoryStore()
	caller := &spyCaller{}
	engine := NewEngine(store, &spyNotifier{}, caller, nil, loc, slog.New(slog.NewTextHandler(io.Discard, nil)))

	lateNight := time.Date(2026, 12, 28, 23, 45, 0, 0, loc)
	// Non-emergency item already past max notifications -> call must be held
	_, _, _ = store.UpsertTrackedItem(ctx, domain.TrackedItem{
		Source:      domain.SourceGmail,
		ExternalID:  "gmail:night",
		Title:       "Late email",
		Tier:        domain.Tier3Critical,
		NotifCount:  1,
		Status:      domain.StatusNotifying,
		NextNotifAt: lateNight,
	})
	_, _ = engine.ProcessDue(ctx, lateNight)
	if caller.calls != 0 {
		t.Fatalf("expected non-emergency call to be held during quiet hours, got %d calls", caller.calls)
	}

	// Emergency item bypasses quiet hours
	_, _, _ = store.UpsertTrackedItem(ctx, domain.TrackedItem{
		Source:      domain.SourceGmail,
		ExternalID:  "gmail:emerg",
		Title:       "[EMERGENCY] Prod Down",
		Tier:        domain.Tier3Critical,
		IsEmergency: true,
		NotifCount:  1,
		Status:      domain.StatusNotifying,
		NextNotifAt: lateNight,
	})
	_, _ = engine.ProcessDue(ctx, lateNight)
	if caller.calls != 1 {
		t.Fatalf("expected emergency call to bypass quiet hours, got %d calls", caller.calls)
	}
}

func TestKillSwitchAndCallRetryCapAndHomeFlow(t *testing.T) {
	ctx := context.Background()
	store := db.NewMemoryStore()
	notifier := &spyNotifier{}
	caller := &spyCaller{}
	bc := &spyBroadcaster{}
	engine := NewEngine(store, notifier, caller, bc, testWIB(), slog.New(slog.NewTextHandler(io.Discard, nil)))

	now := time.Date(2026, 12, 28, 15, 0, 0, 0, testWIB())
	item, _, _ := store.UpsertTrackedItem(ctx, domain.TrackedItem{
		Source:      domain.SourceCalendar,
		ExternalID:  "gcal:cap",
		Title:       "[PECUT] Demo",
		MeetingURL:  "https://meet.google.com/demo-123",
		Tier:        domain.Tier3Critical,
		NotifCount:  1,
		Status:      domain.StatusNotifying,
		NextNotifAt: now,
	})

	// Kill switch blocks everything
	_, _ = store.SetMuted(ctx, true)
	_, _ = engine.ProcessDue(ctx, now)
	if caller.calls != 0 {
		t.Fatal("kill switch failed to block call")
	}

	// Unmute -> attempt #1
	_, _ = store.SetMuted(ctx, false)
	_, _ = engine.ProcessDue(ctx, now)
	if caller.calls != 1 {
		t.Fatalf("expected 1st call attempt, got %d", caller.calls)
	}

	// Unanswered -> schedules 1 retry after 3m
	_ = engine.HandleCallStatusWebhook(ctx, item.ID, "no-answer", now)
	_, _ = engine.ProcessDue(ctx, now.Add(3*time.Minute))
	if caller.calls != 2 {
		t.Fatalf("expected 2nd (final) call attempt, got %d", caller.calls)
	}

	// Another no-answer must NOT trigger a 3rd call (hard cap = 2)
	_ = engine.HandleCallStatusWebhook(ctx, item.ID, "no-answer", now.Add(4*time.Minute))
	_, _ = engine.ProcessDue(ctx, now.Add(10*time.Minute))
	if caller.calls != 2 {
		t.Fatalf("call cap violated: expected max 2 attempts, got %d", caller.calls)
	}

	// User marks OTW then arrives HOME -> active meeting URL returned & broadcast
	_, _ = engine.HandleUserAction(ctx, item.ID, "otw", now.Add(11*time.Minute))
	meet, err := engine.HandleUserArrivedHome(ctx)
	if err != nil || meet == nil || meet.MeetingURL != "https://meet.google.com/demo-123" {
		t.Fatalf("expected active meeting URL on home arrival, got %+v (err=%v)", meet, err)
	}
}
