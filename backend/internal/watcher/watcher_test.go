package watcher

import (
	"testing"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

func TestEvaluateCalendarEvent_HybridFilter(t *testing.T) {
	now := time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)

	t.Run("routes untagged future event to cached AI triage instead of hard-dropping", func(t *testing.T) {
		dec := EvaluateCalendarEvent("Praktikum SAP", "Ruang Lab ERP", "TULT", "", now.Add(2*time.Hour), now)
		if dec.Track || !dec.NeedsAI {
			t.Fatalf("expected untagged timed event to set NeedsAI=true, got %+v", dec)
		}
	})

	t.Run("explicitly skips [SKIP] or [IGNORE] events with zero AI calls", func(t *testing.T) {
		dec := EvaluateCalendarEvent("[SKIP] Gym Push Day", "Chest and triceps", "Gym", "", now.Add(2*time.Hour), now)
		if dec.Track || dec.NeedsAI || !dec.Skipped {
			t.Fatalf("expected [SKIP] event to be skipped cleanly, got %+v", dec)
		}
	})

	t.Run("tracks [PECUT] event >60m away as Tier 1 starting H-60m", func(t *testing.T) {
		start := now.Add(3 * time.Hour)
		dec := EvaluateCalendarEvent("[PECUT] Praktikum SAP", "", "", "", start, now)
		if !dec.Track || dec.Tier != domain.Tier1Scheduled {
			t.Fatalf("expected Tier 1 tracked event, got %+v", dec)
		}
		wantNotif := start.Add(-60 * time.Minute)
		if !dec.NextNotifAt.Equal(wantNotif) {
			t.Fatalf("expected NextNotifAt %v, got %v", wantNotif, dec.NextNotifAt)
		}
	})

	t.Run("auto-detects Google Meet link even without [PECUT] tag", func(t *testing.T) {
		start := now.Add(2 * time.Hour)
		dec := EvaluateCalendarEvent("Sync Kelompok ERP", "Join https://meet.google.com/abc-defg-hij", "", "", start, now)
		if !dec.Track || dec.MeetingURL != "https://meet.google.com/abc-defg-hij" {
			t.Fatalf("expected Meet URL auto-detection, got %+v", dec)
		}
	})

	t.Run("routes sudden event <=60m away directly to Tier 3 Critical", func(t *testing.T) {
		start := now.Add(35 * time.Minute)
		dec := EvaluateCalendarEvent("Meeting Dadakan", "", "", "https://meet.google.com/xyz-1234-abc", start, now)
		if !dec.Track || dec.Tier != domain.Tier3Critical {
			t.Fatalf("expected Tier 3 critical fast-track, got %+v", dec)
		}
	})

	t.Run("detects [EMERGENCY] flag", func(t *testing.T) {
		start := now.Add(20 * time.Minute)
		dec := EvaluateCalendarEvent("[EMERGENCY] Server Down Call", "", "", "", start, now)
		if !dec.Track || !dec.IsEmergency {
			t.Fatalf("expected emergency flag to be set, got %+v", dec)
		}
	})
}

func TestShouldSkipEmail(t *testing.T) {
	if !ShouldSkipEmail([]string{"CATEGORY_PROMOTIONS"}, "promo@toko.id", "Diskon 90%", false) {
		t.Fatal("expected promotions email to be skipped")
	}
	if !ShouldSkipEmail([]string{"INBOX"}, "newsletter@tech.com", "Weekly Digest", true) {
		t.Fatal("expected newsletter with List-Unsubscribe to be skipped")
	}
	if ShouldSkipEmail([]string{"INBOX"}, "notifications@vercel.com", "Deployment Failed on piniance", true) {
		t.Fatal("expected critical Vercel deployment failure alert NOT to be skipped")
	}
	if ShouldSkipEmail([]string{"INBOX"}, "dosen@telkomuniversity.ac.id", "Revisi BAB 2", false) {
		t.Fatal("expected lecturer email NOT to be skipped")
	}
}

func TestGmailWatcher_EvaluatedCachePreventsDuplicateAI(t *testing.T) {
	w := NewGmailWatcher(nil, nil, nil, nil)
	t0 := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)

	if !w.shouldEvaluate("msg-abc-123", t0) {
		t.Fatal("expected first sight of email ID to be evaluated")
	}
	if w.shouldEvaluate("msg-abc-123", t0.Add(90*time.Second)) {
		t.Fatal("expected 90s re-poll of same unread email ID to be skipped (0 duplicate AI calls)")
	}
	if !w.shouldEvaluate("msg-abc-123", t0.Add(49*time.Hour)) {
		t.Fatal("expected entry older than 48h to expire cleanly")
	}
}
