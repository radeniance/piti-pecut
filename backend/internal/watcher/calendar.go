package watcher

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
	"google.golang.org/api/calendar/v3"
	"google.golang.org/api/option"
)

var meetingURLRegex = regexp.MustCompile(`https?://(?:meet\.google\.com/[a-zA-Z0-9-]+|[\w.-]*zoom\.us/j/[^\s"<]+|teams\.microsoft\.com/l/meetup-join/[^\s"<]+)`)

// CalendarDecision describes the hybrid filter verdict for a single Calendar event.
type CalendarDecision struct {
	Track       bool
	MeetingURL  string
	IsEmergency bool
	Tier        domain.EscalationTier
	NextNotifAt time.Time
}

// EvaluateCalendarEvent implements the PRD Hybrid Filter:
// Tracks an event ONLY if the title contains [PECUT] / [EMERGENCY] OR an online meeting URL is detected.
func EvaluateCalendarEvent(title, description, location, hangoutLink string, startTime, now time.Time) CalendarDecision {
	upperTitle := strings.ToUpper(title)
	hasPecut := strings.Contains(upperTitle, "[PECUT]")
	isEmergency := strings.Contains(upperTitle, "[EMERGENCY]")

	meetingURL := strings.TrimSpace(hangoutLink)
	if meetingURL == "" {
		for _, text := range []string{location, description, title} {
			if match := meetingURLRegex.FindString(text); match != "" {
				meetingURL = match
				break
			}
		}
	}

	if !hasPecut && !isEmergency && meetingURL == "" {
		return CalendarDecision{Track: false}
	}

	until := startTime.Sub(now)
	if until <= 0 {
		return CalendarDecision{Track: false}
	}

	// If event starts within <= 60m on first discovery, route directly to Tier 3 Critical fast-track.
	if until <= 60*time.Minute {
		return CalendarDecision{
			Track:       true,
			MeetingURL:  meetingURL,
			IsEmergency: isEmergency,
			Tier:        domain.Tier3Critical,
			NextNotifAt: now,
		}
	}

	return CalendarDecision{
		Track:       true,
		MeetingURL:  meetingURL,
		IsEmergency: isEmergency,
		Tier:        domain.Tier1Scheduled,
		NextNotifAt: startTime.Add(-60 * time.Minute),
	}
}

// CalendarWatcher polls Google Calendar and upserts actionable events into Store.
type CalendarWatcher struct {
	auth   *googleauth.Manager
	store  db.Store
	logger *slog.Logger
}

func NewCalendarWatcher(auth *googleauth.Manager, store db.Store, logger *slog.Logger) *CalendarWatcher {
	return &CalendarWatcher{
		auth:   auth,
		store:  store,
		logger: logger,
	}
}

func (w *CalendarWatcher) PollOnce(ctx context.Context) (int, error) {
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return 0, err
	}

	srv, err := calendar.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return 0, fmt.Errorf("create calendar service: %w", err)
	}

	now := time.Now()
	events, err := srv.Events.List("primary").
		ShowDeleted(false).
		SingleEvents(true).
		TimeMin(now.Format(time.RFC3339)).
		TimeMax(now.Add(24 * time.Hour).Format(time.RFC3339)).
		OrderBy("startTime").
		Do()
	if err != nil {
		return 0, fmt.Errorf("list calendar events: %w", err)
	}

	tracked := 0
	for _, ev := range events.Items {
		if ev.Start == nil || ev.Start.DateTime == "" {
			// Skip all-day events without a specific start time.
			continue
		}
		startTime, err := time.Parse(time.RFC3339, ev.Start.DateTime)
		if err != nil {
			continue
		}

		decision := EvaluateCalendarEvent(ev.Summary, ev.Description, ev.Location, ev.HangoutLink, startTime, now)
		if !decision.Track {
			continue
		}

		st := startTime
		item := domain.TrackedItem{
			Source:      domain.SourceCalendar,
			ExternalID:  "gcal:" + ev.Id,
			Title:       ev.Summary,
			Summary:     strings.TrimSpace(ev.Description),
			MeetingURL:  decision.MeetingURL,
			EventTime:   &st,
			Tier:        decision.Tier,
			IsEmergency: decision.IsEmergency,
			Status:      domain.StatusPending,
			NextNotifAt: decision.NextNotifAt,
		}
		saved, inserted, err := w.store.UpsertTrackedItem(ctx, item)
		if err != nil {
			w.logger.Warn("calendar upsert failed", "event_id", ev.Id, "err", err)
			continue
		}
		tracked++
		if inserted {
			id := saved.ID
			_ = w.store.AppendLog(ctx, &id, "CALENDAR_EVENT_TRACKED", map[string]any{
				"title":       saved.Title,
				"tier":        saved.Tier,
				"meeting_url": saved.MeetingURL,
			})
		}
	}

	return tracked, nil
}
