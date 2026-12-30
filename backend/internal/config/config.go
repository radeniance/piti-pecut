package config

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds all runtime configuration for the PiNiance Brain server.
type Config struct {
	Port                  string
	PublicBaseURL         string
	FrontendOrigin        string
	FrontendDistDir       string
	APISecret             string
	Timezone              string
	Location              *time.Location
	DatabaseURL           string
	GoogleClientID        string
	GoogleClientSecret    string
	GoogleRedirectURL     string
	GeminiAPIKey          string
	GeminiClassifierModel string
	GeminiLiveModel       string
	GeminiLiveVoice       string
	TelegramBotToken      string
	TelegramOwnerChatID   int64
	TwilioAccountSID      string
	TwilioAuthToken       string
	TwilioFromNumber      string
	UserPhoneNumber       string
	CalendarPollInterval  time.Duration
	GmailPollInterval     time.Duration
	EscalationTick        time.Duration
}

// Load reads an optional .env file and environment variables into Config.
func Load(envFile string) (*Config, error) {
	if envFile != "" {
		_ = loadDotEnv(envFile)
	}

	tz := envOr("TIMEZONE", "Asia/Jakarta")
	loc, err := time.LoadLocation(tz)
	if err != nil {
		// Fallback to fixed WIB (+07:00) if tzdata is missing on minimal Windows hosts.
		loc = time.FixedZone("WIB", 7*3600)
	}

	chatID, err := strconv.ParseInt(envOr("TELEGRAM_OWNER_CHAT_ID", "0"), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("invalid TELEGRAM_OWNER_CHAT_ID: %w", err)
	}

	port := envOr("PORT", "8090")
	publicBase := strings.TrimRight(envOr("PUBLIC_BASE_URL", "http://localhost:"+port), "/")

	cfg := &Config{
		Port:                  port,
		PublicBaseURL:         publicBase,
		FrontendOrigin:        envOr("FRONTEND_ORIGIN", "http://localhost:5173"),
		FrontendDistDir:       envOr("FRONTEND_DIST_DIR", "../frontend/dist"),
		APISecret:             envOr("API_SECRET", "dev-local-secret"),
		Timezone:              tz,
		Location:              loc,
		DatabaseURL:           strings.TrimSpace(os.Getenv("DATABASE_URL")),
		GoogleClientID:        strings.TrimSpace(os.Getenv("GOOGLE_CLIENT_ID")),
		GoogleClientSecret:    strings.TrimSpace(os.Getenv("GOOGLE_CLIENT_SECRET")),
		GoogleRedirectURL:     envOr("GOOGLE_REDIRECT_URL", publicBase+"/auth/google/callback"),
		GeminiAPIKey:          strings.TrimSpace(os.Getenv("GEMINI_API_KEY")),
		GeminiClassifierModel: envOr("GEMINI_CLASSIFIER_MODEL", "gemini-helium"),
		GeminiLiveModel:       envOr("GEMINI_LIVE_MODEL", "gemini-live-1"),
		GeminiLiveVoice:       envOr("GEMINI_LIVE_VOICE", "Puck"),
		TelegramBotToken:      strings.TrimSpace(os.Getenv("TELEGRAM_BOT_TOKEN")),
		TelegramOwnerChatID:   chatID,
		TwilioAccountSID:      strings.TrimSpace(os.Getenv("TWILIO_ACCOUNT_SID")),
		TwilioAuthToken:       strings.TrimSpace(os.Getenv("TWILIO_AUTH_TOKEN")),
		TwilioFromNumber:      strings.TrimSpace(os.Getenv("TWILIO_FROM_NUMBER")),
		UserPhoneNumber:       strings.TrimSpace(os.Getenv("USER_PHONE_NUMBER")),
		CalendarPollInterval:  time.Duration(envIntOr("CALENDAR_POLL_SECONDS", 120)) * time.Second,
		GmailPollInterval:     time.Duration(envIntOr("GMAIL_POLL_SECONDS", 90)) * time.Second,
		EscalationTick:        time.Duration(envIntOr("ESCALATION_TICK_SECONDS", 30)) * time.Second,
	}

	return cfg, nil
}

func (c *Config) HasGoogleOAuth() bool {
	return c.GoogleClientID != "" && c.GoogleClientSecret != ""
}

func (c *Config) HasTelegram() bool {
	return c.TelegramBotToken != "" && c.TelegramOwnerChatID != 0
}

func (c *Config) HasTwilio() bool {
	return c.TwilioAccountSID != "" && c.TwilioAuthToken != "" && c.TwilioFromNumber != "" && c.UserPhoneNumber != ""
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

func loadDotEnv(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if os.Getenv(k) == "" {
			_ = os.Setenv(k, v)
		}
	}
	return scanner.Err()
}
