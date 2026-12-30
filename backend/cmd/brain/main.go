package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/api"
	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
	"github.com/radeniance/piti-pecut/backend/internal/notify"
	"github.com/radeniance/piti-pecut/backend/internal/voice"
	"github.com/radeniance/piti-pecut/backend/internal/watcher"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	cfg, err := config.Load(".env")
	if err != nil {
		logger.Error("failed to load config", "err", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Initialize Store: Supabase PostgreSQL when DATABASE_URL is provided, else in-memory dev mode.
	var store db.Store
	if cfg.DatabaseURL != "" {
		pgStore, err := db.NewPostgresStore(ctx, cfg.DatabaseURL)
		if err != nil {
			logger.Error("failed to initialize supabase postgres store", "err", err)
			os.Exit(1)
		}
		store = pgStore
		logger.Info("connected to Supabase PostgreSQL")
	} else {
		store = db.NewMemoryStore()
		logger.Warn("DATABASE_URL not set; running PiNiance Brain in in-memory dev mode")
	}
	defer store.Close()

	aiSvc, err := ai.NewService(ctx, cfg)
	if err != nil {
		logger.Error("failed to initialize Gemini service", "err", err)
		os.Exit(1)
	}

	authMgr := googleauth.NewManager(cfg, store)
	hub := api.NewHub(store, logger)
	tgBot := notify.NewTelegramBot(cfg, store, logger)
	twilioSvc := voice.NewTwilioService(cfg, store, logger)

	engine := escalation.NewEngine(store, tgBot, twilioSvc, hub, cfg.Location, logger)
	tgBot.AttachEngine(engine)
	twilioSvc.AttachEngine(engine)

	calWatcher := watcher.NewCalendarWatcher(authMgr, store, aiSvc, logger)
	gmailWatcher := watcher.NewGmailWatcher(authMgr, store, aiSvc, logger)

	// Start background goroutines (Telegram polling, Escalation ticker, Calendar/Gmail watchers)
	go tgBot.StartPolling(ctx)
	go runTicker(ctx, "escalation_engine", cfg.EscalationTick, logger, func(tickCtx context.Context) error {
		_, err := engine.ProcessDue(tickCtx, time.Now())
		return err
	})
	go runTicker(ctx, "calendar_watcher", cfg.CalendarPollInterval, logger, func(tickCtx context.Context) error {
		if !authMgr.Enabled() {
			return nil
		}
		_, err := calWatcher.PollOnce(tickCtx)
		return err
	})
	go runTicker(ctx, "gmail_watcher", cfg.GmailPollInterval, logger, func(tickCtx context.Context) error {
		if !authMgr.Enabled() {
			return nil
		}
		_, err := gmailWatcher.PollOnce(tickCtx)
		return err
	})

	srv := api.NewServer(cfg, store, authMgr, aiSvc, gmailWatcher, engine, twilioSvc, hub, logger)
	srv.AttachCalendar(calWatcher)
	srv.AttachNotifier(tgBot)
	httpServer := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		logger.Info("PiNiance Brain HTTP/WS listening",
			"addr", "http://localhost:"+cfg.Port,
			"timezone", cfg.Timezone,
			"google_oauth", cfg.HasGoogleOAuth(),
			"telegram", cfg.HasTelegram(),
			"twilio", cfg.HasTwilio(),
		)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("http server error", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	logger.Info("shutting down PiNiance Brain...")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
}

func runTicker(ctx context.Context, name string, interval time.Duration, logger *slog.Logger, fn func(context.Context) error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			tickCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
			if err := fn(tickCtx); err != nil {
				logger.Debug("background tick skipped/errored", "worker", name, "err", err)
			}
			cancel()
		}
	}
}
