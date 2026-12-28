package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
	"github.com/radeniance/piti-pecut/backend/internal/googleauth"
)

func TestAPI_EndToEndFlow(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := &config.Config{
		APISecret:             "test-secret",
		FrontendOrigin:        "http://localhost:5173",
		Location:              time.FixedZone("WIB", 7*3600),
		GeminiClassifierModel: "gemini-helium",
	}
	store := db.NewMemoryStore()
	aiSvc, _ := ai.NewService(context.Background(), cfg)
	authMgr := googleauth.NewManager(cfg, store)
	hub := NewHub(store, logger)
	engine := escalation.NewEngine(store, nil, nil, hub, cfg.Location, logger)
	srv := NewServer(cfg, store, authMgr, aiSvc, nil, engine, nil, hub, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Unauthorized call rejected
	resp, err := http.Get(ts.URL + "/api/state")
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without secret, got %v (err=%v)", resp.StatusCode, err)
	}
	resp.Body.Close()

	doReq := func(method, path string, body any) *http.Response {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("X-PiNiance-Secret", "test-secret")
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	// 2. Create manual item
	createRes := doReq(http.MethodPost, "/api/items", map[string]any{
		"source":       "gmail",
		"title":        "Revisi BAB 2 ERP",
		"summary":      "Mohon revisi malam ini",
		"sender_email": "dosen@telkomuniversity.ac.id",
		"meeting_url":  "https://meet.google.com/erp-meet",
		"tier":         3,
	})
	defer createRes.Body.Close()
	if createRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", createRes.StatusCode)
	}
	var item domain.TrackedItem
	_ = json.NewDecoder(createRes.Body).Decode(&item)

	// 3. Create adaptive draft (must start PENDING_CONFIRM, never auto-sent)
	draftRes := doReq(http.MethodPost, "/api/drafts", map[string]any{
		"tracked_item_id": item.ID,
		"instruction":     "bilang lagi otw pulang dan revisi beres malam ini",
	})
	defer draftRes.Body.Close()
	if draftRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 draft, got %d", draftRes.StatusCode)
	}
	var draft domain.DraftReply
	_ = json.NewDecoder(draftRes.Body).Decode(&draft)
	if draft.Status != domain.DraftPendingConfirm || draft.Tone != domain.ToneFormalAcademic {
		t.Fatalf("unexpected draft: %+v", draft)
	}

	// 4. Confirm draft -> save_draft
	confirmRes := doReq(http.MethodPost, "/api/drafts/"+strconv.FormatInt(draft.ID, 10)+"/confirm", map[string]any{
		"action": "save_draft",
	})
	defer confirmRes.Body.Close()
	if confirmRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 confirm draft, got %d", confirmRes.StatusCode)
	}

	// 5. Mark OTW then HOME -> returns active_meeting URL
	actRes := doReq(http.MethodPost, "/api/items/"+strconv.FormatInt(item.ID, 10)+"/action", map[string]any{"action": "otw"})
	actRes.Body.Close()
	homeRes := doReq(http.MethodPost, "/api/presence", map[string]any{"state": "HOME"})
	defer homeRes.Body.Close()
	var homeOut struct {
		ActiveMeeting *domain.TrackedItem `json:"active_meeting"`
	}
	_ = json.NewDecoder(homeRes.Body).Decode(&homeOut)
	if homeOut.ActiveMeeting == nil || homeOut.ActiveMeeting.MeetingURL != "https://meet.google.com/erp-meet" {
		t.Fatalf("expected active_meeting on HOME arrival, got %+v", homeOut)
	}

	// 6. Live tool delegate_to_antigravity: safe task allowed, destructive task gated
	safeDel := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "delegate_to_antigravity",
		"args": map[string]any{"task": "cek modul S4H00 di CeLOE LMS"},
	})
	defer safeDel.Body.Close()
	var safeOut map[string]any
	_ = json.NewDecoder(safeDel.Body).Decode(&safeOut)
	if safeOut["status"] != "delegated" {
		t.Fatalf("expected safe task to be delegated, got %+v", safeOut)
	}

	dangerDel := doReq(http.MethodPost, "/api/live/tool-call", map[string]any{
		"name": "delegate_to_antigravity",
		"args": map[string]any{"task": "hapus folder downloads sekarang"},
	})
	defer dangerDel.Body.Close()
	var dangerOut map[string]any
	_ = json.NewDecoder(dangerDel.Body).Decode(&dangerOut)
	if dangerOut["status"] != "confirmation_required" {
		t.Fatalf("expected destructive task to require confirmation, got %+v", dangerOut)
	}
}
