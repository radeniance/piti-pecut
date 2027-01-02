package domain

import (
	"encoding/json"
	"time"
)

type PresenceState string

const (
	PresenceAway PresenceState = "AWAY"
	PresenceOTW  PresenceState = "OTW"
	PresenceHome PresenceState = "HOME"
)

type ItemSource string

const (
	SourceCalendar ItemSource = "calendar"
	SourceGmail    ItemSource = "gmail"
	SourceWhatsApp ItemSource = "whatsapp"
)

type EscalationTier int

const (
	// Tier1Scheduled: Calendar [PECUT] or Meet/Zoom events (>60m out), start H-60m, 3x every 10m -> call at H-30m.
	Tier1Scheduled EscalationTier = 1
	// Tier2Urgent: Urgent Gmail/messages, 3x every 5m -> call at +15m.
	Tier2Urgent EscalationTier = 2
	// Tier3Critical: Time-sensitive (<60m action needed), 1x notif -> wait 5m -> call immediately.
	Tier3Critical EscalationTier = 3
)

type ItemStatus string

const (
	StatusPending       ItemStatus = "PENDING"
	StatusNotifying     ItemStatus = "NOTIFYING"
	StatusEscalatedCall ItemStatus = "ESCALATED_CALL"
	StatusConfirmed     ItemStatus = "CONFIRMED"
	StatusOTW           ItemStatus = "OTW"
	StatusDeclined      ItemStatus = "DECLINED"
	StatusExpired       ItemStatus = "EXPIRED"
)

type DraftTone string

const (
	ToneFormalAcademic DraftTone = "FORMAL_ACADEMIC"
	ToneFormalBusiness DraftTone = "FORMAL_BUSINESS"
	ToneCasualPolite   DraftTone = "CASUAL_POLITE"
)

type DraftStatus string

const (
	DraftPendingConfirm DraftStatus = "PENDING_CONFIRM"
	DraftSent           DraftStatus = "SENT"
	DraftSavedGmail     DraftStatus = "SAVED_DRAFT"
	DraftDiscarded      DraftStatus = "DISCARDED"
)

// UserSettings is a single-row personal configuration record.
type UserSettings struct {
	ID              int64         `json:"id"`
	PresenceState   PresenceState `json:"presence_state"`
	IsMuted         bool          `json:"is_muted"`
	QuietHoursStart string        `json:"quiet_hours_start"` // HH:MM in local TZ (default 23:00)
	QuietHoursEnd   string        `json:"quiet_hours_end"`   // HH:MM in local TZ (default 06:00)
	LaptopOnline    bool          `json:"laptop_online"`
	VoiceName       string        `json:"voice_name"`
	PersonaPrompt   string        `json:"persona_prompt"`
	UpdatedAt       time.Time     `json:"updated_at"`
}

// OAuthToken persists OAuth2 tokens for Google Calendar & Gmail.
type OAuthToken struct {
	Provider     string    `json:"provider"`
	AccessToken  string    `json:"-"`
	RefreshToken string    `json:"-"`
	TokenType    string    `json:"token_type"`
	Expiry       time.Time `json:"expiry"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// TrackedItem represents a Calendar event or urgent Gmail thread tracked by the escalation engine.
type TrackedItem struct {
	ID              int64          `json:"id"`
	Source          ItemSource     `json:"source"`
	ExternalID      string         `json:"external_id"`
	ThreadID        string         `json:"thread_id,omitempty"`
	Title           string         `json:"title"`
	Summary         string         `json:"summary"`
	MeetingURL      string         `json:"meeting_url,omitempty"`
	SenderEmail     string         `json:"sender_email,omitempty"`
	EventTime       *time.Time     `json:"event_time,omitempty"`
	Tier            EscalationTier `json:"tier"`
	IsEmergency     bool           `json:"is_emergency"`
	Status          ItemStatus     `json:"status"`
	NotifCount      int            `json:"notif_count"`
	NextNotifAt     time.Time      `json:"next_notif_at"`
	CallAttempts    int            `json:"call_attempts"`
	CallAnswered    bool           `json:"call_answered"`
	LastCallAt      *time.Time     `json:"last_call_at,omitempty"`
	CreatedAt       time.Time      `json:"created_at"`
	UpdatedAt       time.Time      `json:"updated_at"`
}

// MaxNotifications returns the tier's notification threshold before PSTN call escalation.
func (t EscalationTier) MaxNotifications() int {
	if t == Tier3Critical {
		return 1
	}
	return 3
}

// NotifyInterval returns the wait interval between notifications for this tier.
func (t EscalationTier) NotifyInterval() time.Duration {
	if t == Tier1Scheduled {
		return 10 * time.Minute
	}
	return 5 * time.Minute
}

// DraftReply stores an AI-drafted Gmail/message reply gated by mandatory explicit confirmation.
type DraftReply struct {
	ID              int64       `json:"id"`
	TrackedItemID   int64       `json:"tracked_item_id"`
	Channel         ItemSource  `json:"channel"`
	RecipientEmail  string      `json:"recipient_email"`
	Subject         string      `json:"subject"`
	ThreadID        string      `json:"thread_id,omitempty"`
	Tone            DraftTone   `json:"tone"`
	UserInstruction string      `json:"user_instruction"`
	DraftBody       string      `json:"draft_body"`
	Status          DraftStatus `json:"status"`
	ExternalDraftID string      `json:"external_draft_id,omitempty"`
	CreatedAt       time.Time   `json:"created_at"`
	UpdatedAt       time.Time   `json:"updated_at"`
}

// EscalationLog records every notification, callback, state change, and call event for auditability.
type EscalationLog struct {
	ID            int64           `json:"id"`
	TrackedItemID *int64          `json:"tracked_item_id,omitempty"`
	Action        string          `json:"action"`
	Details       json.RawMessage `json:"details"`
	CreatedAt     time.Time       `json:"created_at"`
}

type MemoryTier string

const (
	MemoryTierCore    MemoryTier = "core"
	MemoryTierArchive MemoryTier = "archive"
)

type MemoryCategory string

const (
	MemoryCategoryProfile    MemoryCategory = "profile"
	MemoryCategoryHabit      MemoryCategory = "habit"
	MemoryCategoryPreference MemoryCategory = "preference"
	MemoryCategoryWorkflow   MemoryCategory = "workflow"
	MemoryCategoryFact       MemoryCategory = "fact"
)

// UserMemory stores one Hermes-Lite durable fact, user habit, or learned workflow preference.
type UserMemory struct {
	ID         int64          `json:"id"`
	Key        string         `json:"key"`
	Tier       MemoryTier     `json:"tier"`
	Category   MemoryCategory `json:"category"`
	Content    string         `json:"content"`
	Confidence int            `json:"confidence"`
	UseCount   int            `json:"use_count"`
	CreatedAt  time.Time      `json:"created_at"`
	UpdatedAt  time.Time      `json:"updated_at"`
}
