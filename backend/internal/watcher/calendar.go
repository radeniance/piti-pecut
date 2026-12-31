package watcher

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
	"google.golang.org/api/calendar/v3"
	"google.golang.org/api/option"
)

var meetingURLRegex = regexp.MustCompile(`https?://(?:meet\.google\.com/[a-zA-Z0-9-]+|[\w.-]*zoom\.us/j/[^\s"<]+|teams\.microsoft\.com/l/meetup-join/[^\s"<]+)`)

// CalendarDecision describes the 3-layer natural filter verdict for a single Calendar event.
type CalendarDecision struct {
	Track       bool
	NeedsAI     bool
	Skipped     bool
	MeetingURL  string
	IsEmergency bool
	Tier        domain.EscalationTier
	NextNotifAt time.Time
}

// UpcomingEvent represents a clean Calendar event returned for live voice schedule awareness.
type UpcomingEvent struct {
	ID         string    `json:"id"`
	Title      string    `json:"title"`
	StartTime  time.Time `json:"start_time"`
	EndTime    time.Time `json:"end_time,omitempty"`
	Location   string    `json:"location,omitempty"`
	MeetingURL string    `json:"meeting_url,omitempty"`
	AllDay     bool      `json:"all_day,omitempty"`
	HTMLURL    string    `json:"html_url,omitempty"`
}

// CreateEventInput holds validated fields for creating a new Google Calendar event.
type CreateEventInput struct {
	Title       string
	Description string
	Location    string
	StartTime   time.Time
	EndTime     time.Time
	TimeZone    string
}

// CreateEvent inserts a new timed event into the owner's primary Google Calendar.
func (w *CalendarWatcher) CreateEvent(ctx context.Context, in CreateEventInput) (*UpcomingEvent, error) {
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return nil, err
	}
	srv, err := calendar.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return nil, fmt.Errorf("create calendar service: %w", err)
	}

	tz := strings.TrimSpace(in.TimeZone)
	if tz == "" {
		tz = "Asia/Jakarta"
	}
	ev := &calendar.Event{
		Summary:     strings.TrimSpace(in.Title),
		Description: strings.TrimSpace(in.Description),
		Location:    strings.TrimSpace(in.Location),
		Start: &calendar.EventDateTime{
			DateTime: in.StartTime.Format(time.RFC3339),
			TimeZone: tz,
		},
		End: &calendar.EventDateTime{
			DateTime: in.EndTime.Format(time.RFC3339),
			TimeZone: tz,
		},
	}

	created, err := srv.Events.Insert("primary", ev).Do()
	if err != nil {
		return nil, fmt.Errorf("insert calendar event: %w", err)
	}

	return &UpcomingEvent{
		ID:        created.Id,
		Title:     created.Summary,
		StartTime: in.StartTime,
		EndTime:   in.EndTime,
		Location:  created.Location,
		HTMLURL:   created.HtmlLink,
	}, nil
}

// EvaluateCalendarEvent implements Layer 1 of PiNiance's 3-Layer Natural Calendar Filter:
// - Explicit [SKIP] / [IGNORE] -> Skipped immediately (0 tokens).
// - Explicit [PECUT] / [EMERGENCY] OR online meeting URL -> Track immediately (0 tokens).
// - Other future timed events -> flagged NeedsAI=true for one-time cached context evaluation.
func EvaluateCalendarEvent(title, description, location, hangoutLink string, startTime, now time.Time) CalendarDecision {
	upperTitle := strings.ToUpper(title)
	if strings.Contains(upperTitle, "[SKIP]") || strings.Contains(upperTitle, "[IGNORE]") {
		return CalendarDecision{Track: false, Skipped: true}
	}

	until := startTime.Sub(now)
	if until <= 0 {
		return CalendarDecision{Track: false}
	}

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
		return CalendarDecision{Track: false, NeedsAI: true}
	}

	return buildTrackedDecision(meetingURL, isEmergency, false, startTime, now)
}

func buildTrackedDecision(meetingURL string, isEmergency, isCritical bool, startTime, now time.Time) CalendarDecision {
	until := startTime.Sub(now)
	if until <= 60*time.Minute || isEmergency || isCritical {
		nextAt := now
		if until > 60*time.Minute {
			nextAt = startTime.Add(-60 * time.Minute)
		}
		return CalendarDecision{
			Track:       true,
			MeetingURL:  meetingURL,
			IsEmergency: isEmergency,
			Tier:        domain.Tier3Critical,
			NextNotifAt: nextAt,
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
	auth      *googleauth.Manager
	store     db.Store
	aiSvc     *ai.Service
	logger    *slog.Logger
	evalMu    sync.Mutex
	evaluated map[string]ai.CalendarClassification
}

func NewCalendarWatcher(auth *googleauth.Manager, store db.Store, aiSvc *ai.Service, logger *slog.Logger) *CalendarWatcher {
	return &CalendarWatcher{
		auth:      auth,
		store:     store,
		aiSvc:     aiSvc,
		logger:    logger,
		evaluated: make(map[string]ai.CalendarClassification),
	}
}

// ListUpcomingEvents returns upcoming primary Google Calendar events within the given lookahead window (hours).
func (w *CalendarWatcher) ListUpcomingEvents(ctx context.Context, hours int) ([]UpcomingEvent, error) {
	if hours <= 0 {
		hours = 24
	}
	if hours > 72 {
		hours = 72
	}
	httpClient, err := w.auth.HTTPClient(ctx)
	if err != nil {
		return nil, err
	}

	srv, err := calendar.NewService(ctx, option.WithHTTPClient(httpClient))
	if err != nil {
		return nil, fmt.Errorf("create calendar service: %w", err)
	}

	now := time.Now()
	events, err := srv.Events.List("primary").
		ShowDeleted(false).
		SingleEvents(true).
		TimeMin(now.Format(time.RFC3339)).
		TimeMax(now.Add(time.Duration(hours) * time.Hour).Format(time.RFC3339)).
		OrderBy("startTime").
		Do()
	if err != nil {
		return nil, fmt.Errorf("list calendar events: %w", err)
	}

	out := make([]UpcomingEvent, 0, len(events.Items))
	for _, ev := range events.Items {
		if ev.Start == nil {
			continue
		}
		item := UpcomingEvent{
			ID:       ev.Id,
			Title:    ev.Summary,
			Location: ev.Location,
		}
		if ev.Start.DateTime != "" {
			if st, err := time.Parse(time.RFC3339, ev.Start.DateTime); err == nil {
				item.StartTime = st
			}
			if ev.End != nil && ev.End.DateTime != "" {
				if et, err := time.Parse(time.RFC3339, ev.End.DateTime); err == nil {
					item.EndTime = et
				}
			}
		} else if ev.Start.Date != "" {
			item.AllDay = true
			if st, err := time.Parse("2006-01-02", ev.Start.Date); err == nil {
				item.StartTime = st
			}
		}
		murl := strings.TrimSpace(ev.HangoutLink)
		if murl == "" {
			for _, text := range []string{ev.Location, ev.Description, ev.Summary} {
				if match := meetingURLRegex.FindString(text); match != "" {
					murl = match
					break
				}
			}
		}
		item.MeetingURL = murl
		out = append(out, item)
	}
	return out, nil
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
		aiReason := ""
		if decision.NeedsAI && w.aiSvc != nil {
			cacheKey := ev.Id + ":" + ev.Updated
			w.evalMu.Lock()
			verdict, cached := w.evaluated[cacheKey]
			w.evalMu.Unlock()

			if !cached {
				cls, clsErr := w.aiSvc.ClassifyCalendarEvent(ctx, ev.Summary, ev.Description, ev.Location, startTime)
				if clsErr != nil {
					w.logger.Debug("calendar AI fallback used", "event_id", ev.Id, "err", clsErr)
				}
				verdict = cls
				w.evalMu.Lock()
				w.evaluated[cacheKey] = verdict
				w.evalMu.Unlock()
			}
			if verdict.ShouldTrack {
				decision = buildTrackedDecision("", false, verdict.Urgency == "CRITICAL", startTime, now)
				aiReason = verdict.Reason
			}
		}
		if !decision.Track {
			continue
		}

		summary := strings.TrimSpace(ev.Description)
		if summary == "" && aiReason != "" {
			summary = aiReason
		}

		st := startTime
		item := domain.TrackedItem{
			Source:      domain.SourceCalendar,
			ExternalID:  "gcal:" + ev.Id,
			Title:       ev.Summary,
			Summary:     summary,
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
