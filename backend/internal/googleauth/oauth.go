package googleauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"

	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
	"google.golang.org/api/calendar/v3"
	"google.golang.org/api/gmail/v1"
)

const ProviderGoogle = "google"

// Manager handles Google OAuth2 authorization and persistent auto-refreshing tokens.
type Manager struct {
	oauthCfg *oauth2.Config
	store    db.Store
}

func NewManager(cfg *config.Config, store db.Store) *Manager {
	oauthCfg := &oauth2.Config{
		ClientID:     cfg.GoogleClientID,
		ClientSecret: cfg.GoogleClientSecret,
		RedirectURL:  cfg.GoogleRedirectURL,
		Endpoint:     google.Endpoint,
		Scopes: []string{
			calendar.CalendarReadonlyScope,
			gmail.GmailModifyScope,
			gmail.GmailComposeScope,
		},
	}
	return &Manager{
		oauthCfg: oauthCfg,
		store:    store,
	}
}

func (m *Manager) Enabled() bool {
	return m.oauthCfg.ClientID != "" && m.oauthCfg.ClientSecret != ""
}

// AuthURL builds the Google OAuth2 consent link requesting offline refresh_token.
func (m *Manager) AuthURL(state string) string {
	return m.oauthCfg.AuthCodeURL(state, oauth2.AccessTypeOffline, oauth2.ApprovalForce)
}

// ExchangeAndSave exchanges the OAuth callback code for tokens and persists them to Store.
func (m *Manager) ExchangeAndSave(ctx context.Context, code string) error {
	if !m.Enabled() {
		return errors.New("google oauth2 is not configured")
	}
	tok, err := m.oauthCfg.Exchange(ctx, code)
	if err != nil {
		return fmt.Errorf("exchange google oauth code: %w", err)
	}
	return m.store.SaveOAuthToken(ctx, domain.OAuthToken{
		Provider:     ProviderGoogle,
		AccessToken:  tok.AccessToken,
		RefreshToken: tok.RefreshToken,
		TokenType:    tok.TokenType,
		Expiry:       tok.Expiry,
	})
}

// HTTPClient returns an authenticated *http.Client that persists refreshed tokens automatically.
func (m *Manager) HTTPClient(ctx context.Context) (*http.Client, error) {
	if !m.Enabled() {
		return nil, errors.New("google oauth2 is not configured")
	}
	saved, err := m.store.GetOAuthToken(ctx, ProviderGoogle)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errors.New("google account not connected; visit /auth/google/login first")
	}

	initial := &oauth2.Token{
		AccessToken:  saved.AccessToken,
		RefreshToken: saved.RefreshToken,
		TokenType:    saved.TokenType,
		Expiry:       saved.Expiry,
	}

	baseSource := m.oauthCfg.TokenSource(ctx, initial)
	persisting := &persistingTokenSource{
		base:  baseSource,
		last:  initial.AccessToken,
		store: m.store,
	}
	return oauth2.NewClient(ctx, persisting), nil
}

type persistingTokenSource struct {
	mu    sync.Mutex
	base  oauth2.TokenSource
	last  string
	store db.Store
}

func (p *persistingTokenSource) Token() (*oauth2.Token, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	tok, err := p.base.Token()
	if err != nil {
		return nil, err
	}
	if tok.AccessToken != p.last {
		p.last = tok.AccessToken
		_ = p.store.SaveOAuthToken(context.Background(), domain.OAuthToken{
			Provider:     ProviderGoogle,
			AccessToken:  tok.AccessToken,
			RefreshToken: tok.RefreshToken,
			TokenType:    tok.TokenType,
			Expiry:       tok.Expiry,
		})
	}
	return tok, nil
}
