package voice

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/radeniance/piti-pecut/backend/internal/ai"
	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/db"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"github.com/radeniance/piti-pecut/backend/internal/escalation"
)

// TwilioService manages outbound PSTN persuasion calls and bidirectional Media Streams -> Gemini Live bridging.
type TwilioService struct {
	cfg        *config.Config
	store      db.Store
	engine     *escalation.Engine
	httpClient *http.Client
	upgrader   websocket.Upgrader
	logger     *slog.Logger
}

func NewTwilioService(cfg *config.Config, store db.Store, logger *slog.Logger) *TwilioService {
	return &TwilioService{
		cfg:        cfg,
		store:      store,
		httpClient: &http.Client{Timeout: 15 * time.Second},
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		},
		logger: logger,
	}
}

// AttachEngine wires the escalation engine after construction to break circular dependency cleanly.
func (t *TwilioService) AttachEngine(engine *escalation.Engine) {
	t.engine = engine
}

// PlacePersuasionCall dials the user's phone via Twilio REST API. Falls back to logged mock if unconfigured.
func (t *TwilioService) PlacePersuasionCall(ctx context.Context, item domain.TrackedItem) (string, error) {
	if !t.cfg.HasTwilio() {
		mockSID := fmt.Sprintf("MOCK-TWILIO-ITEM-%d", item.ID)
		t.logger.Info("twilio unconfigured; simulated persuasion call", "call_sid", mockSID, "title", item.Title)
		return mockSID, nil
	}

	twimlURL := fmt.Sprintf("%s/webhooks/twilio/twiml?item_id=%d", t.cfg.PublicBaseURL, item.ID)
	statusURL := fmt.Sprintf("%s/webhooks/twilio/status?item_id=%d", t.cfg.PublicBaseURL, item.ID)

	form := url.Values{}
	form.Set("To", t.cfg.UserPhoneNumber)
	form.Set("From", t.cfg.TwilioFromNumber)
	form.Set("Url", twimlURL)
	form.Set("StatusCallback", statusURL)
	form.Set("StatusCallbackEvent", "answered")
	form.Add("StatusCallbackEvent", "completed")
	form.Set("Timeout", "25")

	endpoint := fmt.Sprintf("https://api.twilio.com/2010-04-01/Accounts/%s/Calls.json", t.cfg.TwilioAccountSID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.SetBasicAuth(t.cfg.TwilioAccountSID, t.cfg.TwilioAuthToken)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("twilio dial request: %w", err)
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("twilio dial HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var parsed struct {
		SID string `json:"sid"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", err
	}
	return parsed.SID, nil
}

// HandleTwiML serves the TwiML instructions connecting the phone call to our Media Streams WebSocket.
func (t *TwilioService) HandleTwiML(w http.ResponseWriter, r *http.Request) {
	itemID := r.URL.Query().Get("item_id")
	wsBase := strings.Replace(t.cfg.PublicBaseURL, "https://", "wss://", 1)
	wsBase = strings.Replace(wsBase, "http://", "ws://", 1)
	streamURL := fmt.Sprintf("%s/ws/twilio/media?item_id=%s", wsBase, url.QueryEscape(itemID))

	w.Header().Set("Content-Type", "application/xml")
	_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="%s" />
  </Connect>
</Response>`, streamURL)
}

// HandleStatusWebhook receives Twilio call lifecycle status callbacks (answered/no-answer/busy/completed).
func (t *TwilioService) HandleStatusWebhook(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	itemID, err := strconv.ParseInt(r.URL.Query().Get("item_id"), 10, 64)
	if err != nil || itemID <= 0 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	callStatus := r.FormValue("CallStatus")
	if t.engine != nil && callStatus != "" {
		if err := t.engine.HandleCallStatusWebhook(r.Context(), itemID, callStatus, time.Now()); err != nil {
			t.logger.Warn("handle call status webhook failed", "item_id", itemID, "status", callStatus, "err", err)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// HandleMediaStream bridges bidirectional Twilio Media Streams audio (8 kHz mu-law)
// with Gemini Live BidiGenerateContent (v1beta, gemini-live-1, 8 kHz PCM input / 24 kHz PCM output).
func (t *TwilioService) HandleMediaStream(w http.ResponseWriter, r *http.Request) {
	twilioWS, err := t.upgrader.Upgrade(w, r, nil)
	if err != nil {
		t.logger.Warn("twilio media ws upgrade failed", "err", err)
		return
	}
	defer twilioWS.Close()

	itemID, _ := strconv.ParseInt(r.URL.Query().Get("item_id"), 10, 64)
	var item *domain.TrackedItem
	if itemID > 0 {
		item, _ = t.store.GetTrackedItem(r.Context(), itemID)
	}

	if t.cfg.GeminiAPIKey == "" {
		t.logger.Warn("GEMINI_API_KEY missing; closing twilio media stream")
		return
	}

	geminiURL := fmt.Sprintf("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=%s", url.QueryEscape(t.cfg.GeminiAPIKey))
	geminiWS, _, err := websocket.DefaultDialer.DialContext(r.Context(), geminiURL, nil)
	if err != nil {
		t.logger.Error("connect gemini live ws failed", "err", err)
		return
	}
	defer geminiWS.Close()

	// Send BidiGenerateContent setup with PiNiance persuasion persona & function tools.
	setupMsg := map[string]any{
		"setup": map[string]any{
			"model": "models/" + t.cfg.GeminiLiveModel,
			"generationConfig": map[string]any{
				"responseModalities": []string{"AUDIO"},
				"speechConfig": map[string]any{
					"voiceConfig": map[string]any{
						"prebuiltVoiceConfig": map[string]any{
							"voiceName": t.cfg.GeminiLiveVoice,
						},
					},
				},
			},
			"systemInstruction": map[string]any{
				"parts": []map[string]string{
					{"text": ai.BuildPersuasionSystemPrompt(item, "twilio_escalation_call")},
				},
			},
			"tools": []map[string]any{
				{
					"functionDeclarations": []map[string]any{
						{
							"name":        "set_user_state",
							"description": "Update user state to OTW or CONFIRMED when Mandor agrees to attend.",
							"parameters": map[string]any{
								"type": "OBJECT",
								"properties": map[string]any{
									"state": map[string]any{"type": "STRING"},
								},
								"required": []string{"state"},
							},
						},
						{
							"name":        "decline_event",
							"description": "Mark the active event declined after user insists on skipping.",
							"parameters": map[string]any{
								"type":       "OBJECT",
								"properties": map[string]any{},
							},
						},
					},
				},
			},
		},
	}
	if err := geminiWS.WriteJSON(setupMsg); err != nil {
		t.logger.Error("send gemini live setup failed", "err", err)
		return
	}

	var streamSID string
	done := make(chan struct{})

	// Goroutine: Gemini Live -> Twilio (24 kHz PCM -> 8 kHz mu-law) + tool call dispatch
	go func() {
		defer close(done)
		for {
			_, raw, err := geminiWS.ReadMessage()
			if err != nil {
				return
			}
			var msg map[string]any
			if err := json.Unmarshal(raw, &msg); err != nil {
				continue
			}

			// Handle Gemini function calls during the phone call
			if tc, ok := msg["toolCall"].(map[string]any); ok {
				t.handleGeminiToolCall(r.Context(), geminiWS, itemID, tc)
			}

			// Forward audio chunks back to Twilio phone line
			if sc, ok := msg["serverContent"].(map[string]any); ok {
				if mt, ok := sc["modelTurn"].(map[string]any); ok {
					if parts, ok := mt["parts"].([]any); ok {
						for _, p := range parts {
							part, ok := p.(map[string]any)
							if !ok {
								continue
							}
							inline, ok := part["inlineData"].(map[string]any)
							if !ok {
								continue
							}
							b64, _ := inline["data"].(string)
							if b64 == "" || streamSID == "" {
								continue
							}
							pcm24k, err := base64.StdEncoding.DecodeString(b64)
							if err != nil {
								continue
							}
							pcm8k := DownsamplePCM24kTo8k(pcm24k)
							mulaw := PCM16LEToMuLaw(pcm8k)
							_ = twilioWS.WriteJSON(map[string]any{
								"event":     "media",
								"streamSid": streamSID,
								"media": map[string]string{
									"payload": base64.StdEncoding.EncodeToString(mulaw),
								},
							})
						}
					}
				}
			}
		}
	}()

	// Main loop: Twilio -> Gemini Live (8 kHz mu-law -> 8 kHz PCM16LE)
	for {
		_, raw, err := twilioWS.ReadMessage()
		if err != nil {
			break
		}
		var evt struct {
			Event string `json:"event"`
			Start struct {
				StreamSID string `json:"streamSid"`
			} `json:"start"`
			Media struct {
				Payload string `json:"payload"`
			} `json:"media"`
		}
		if err := json.Unmarshal(raw, &evt); err != nil {
			continue
		}

		switch evt.Event {
		case "start":
			streamSID = evt.Start.StreamSID
			// Prompt PiNiance to greet Mandor immediately upon pickup.
			_ = geminiWS.WriteJSON(map[string]any{
				"clientContent": map[string]any{
					"turns": []map[string]any{
						{
							"role":  "user",
							"parts": []map[string]string{{"text": "Halo? PiNiance?"}},
						},
					},
					"turnComplete": true,
				},
			})
		case "media":
			mulaw, err := base64.StdEncoding.DecodeString(evt.Media.Payload)
			if err != nil {
				continue
			}
			pcm8k := MuLawToPCM16LE(mulaw)
			_ = geminiWS.WriteJSON(map[string]any{
				"realtimeInput": map[string]any{
					"mediaChunks": []map[string]string{
						{
							"mimeType": "audio/pcm;rate=8000",
							"data":     base64.StdEncoding.EncodeToString(pcm8k),
						},
					},
				},
			})
		case "stop":
			return
		}
	}

	<-done
}

func (t *TwilioService) handleGeminiToolCall(ctx context.Context, geminiWS *websocket.Conn, itemID int64, tc map[string]any) {
	calls, ok := tc["functionCalls"].([]any)
	if !ok {
		return
	}
	var responses []map[string]any
	for _, rawCall := range calls {
		fc, ok := rawCall.(map[string]any)
		if !ok {
			continue
		}
		id, _ := fc["id"].(string)
		name, _ := fc["name"].(string)
		args, _ := fc["args"].(map[string]any)

		result := map[string]any{"ok": true}
		if t.engine != nil && itemID > 0 {
			switch name {
			case "set_user_state":
				st, _ := args["state"].(string)
				if strings.EqualFold(st, "OTW") {
					_, _ = t.engine.HandleUserAction(ctx, itemID, "otw", time.Now())
					result["state"] = "OTW"
				} else {
					_, _ = t.engine.HandleUserAction(ctx, itemID, "confirm", time.Now())
					result["state"] = "CONFIRMED"
				}
			case "decline_event":
				_, _ = t.engine.HandleUserAction(ctx, itemID, "decline", time.Now())
				result["status"] = "DECLINED"
			}
		}

		responses = append(responses, map[string]any{
			"id":       id,
			"name":     name,
			"response": result,
		})
	}

	if len(responses) > 0 {
		_ = geminiWS.WriteJSON(map[string]any{
			"toolResponse": map[string]any{
				"functionResponses": responses,
			},
		})
	}
}
