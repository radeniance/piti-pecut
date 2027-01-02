package ai

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"

	"google.golang.org/genai"
)

// SkyDiveUIAElement represents one interactive control extracted from Windows UI Automation
// using normalized [0..1000] screen coordinates.
type SkyDiveUIAElement struct {
	ID   int    `json:"id"`
	Role string `json:"role"`
	Name string `json:"name"`
	NX   int    `json:"nx"`
	NY   int    `json:"ny"`
}

// SkyDiveHistoryEntry captures one previously executed step so the planner avoids repeating mistakes.
type SkyDiveHistoryEntry struct {
	Step    int    `json:"step"`
	Action  string `json:"action"`
	Thought string `json:"thought"`
	X       int    `json:"x,omitempty"`
	Y       int    `json:"y,omitempty"`
	Text    string `json:"text,omitempty"`
	Result  string `json:"result"`
}

// SkyDiveStepRequest is sent from Desktop Rust to Go Brain for each on-demand vision step.
type SkyDiveStepRequest struct {
	Goal            string                `json:"goal"`
	Step            int                   `json:"step"`
	MaxSteps        int                   `json:"max_steps"`
	ActiveWindow    string                `json:"active_window"`
	SensitiveWindow bool                  `json:"sensitive_window"`
	ScreenChanged   bool                  `json:"screen_changed"`
	UIAElements     []SkyDiveUIAElement   `json:"uia_elements"`
	History         []SkyDiveHistoryEntry `json:"history"`
	ImageBase64     string                `json:"image_base64,omitempty"`
	ImageMIME       string                `json:"image_mime,omitempty"`
	RawRGBBase64    string                `json:"raw_rgb_base64,omitempty"`
	ImageWidth      int                   `json:"image_width,omitempty"`
	ImageHeight     int                   `json:"image_height,omitempty"`
	MatchedSkills   string                `json:"-"`
	CoreMemories    []string              `json:"-"`
}

// SkyDiveStepDecision is the single atomic GUI action returned by Gemini Vision + server safety gates.
type SkyDiveStepDecision struct {
	Action        string `json:"action"` // click | double_click | right_click | drag | type | hotkey | scroll | wait | ask_confirm | done | abort
	PlannedAction string `json:"planned_action,omitempty"`
	TargetUIAID   int    `json:"target_uia_id,omitempty"`
	X             int    `json:"x"`
	Y             int    `json:"y"`
	X2            int    `json:"x2,omitempty"`
	Y2            int    `json:"y2,omitempty"`
	Text          string `json:"text,omitempty"`
	ScrollDelta   int    `json:"scroll_delta,omitempty"`
	Thought       string `json:"thought"`
	Risky         bool   `json:"risky"`
	ConfirmReason string `json:"confirm_reason,omitempty"`
	Summary       string `json:"summary,omitempty"`
	ModelUsed     string `json:"model_used,omitempty"`
}

var validSkyDiveActions = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"drag":         true,
	"type":         true,
	"hotkey":       true,
	"scroll":       true,
	"wait":         true,
	"ask_confirm":  true,
	"done":         true,
	"abort":        true,
}

// PrepareSkyDiveJPEG normalizes an incoming PNG, JPEG, or raw RGB screenshot into a compact JPEG (~60-110KB).
func PrepareSkyDiveJPEG(req SkyDiveStepRequest) ([]byte, error) {
	if strings.TrimSpace(req.RawRGBBase64) != "" {
		if req.ImageWidth <= 0 || req.ImageHeight <= 0 || req.ImageWidth > 3840 || req.ImageHeight > 2160 {
			return nil, errors.New("invalid raw_rgb dimensions")
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(req.RawRGBBase64))
		if err != nil {
			return nil, fmt.Errorf("decode raw_rgb_base64: %w", err)
		}
		expected := req.ImageWidth * req.ImageHeight * 3
		if len(raw) < expected {
			return nil, fmt.Errorf("raw_rgb buffer too small: got %d need %d", len(raw), expected)
		}
		img := image.NewRGBA(image.Rect(0, 0, req.ImageWidth, req.ImageHeight))
		idx := 0
		for y := 0; y < req.ImageHeight; y++ {
			for x := 0; x < req.ImageWidth; x++ {
				img.SetRGBA(x, y, color.RGBA{
					R: raw[idx],
					G: raw[idx+1],
					B: raw[idx+2],
					A: 255,
				})
				idx += 3
			}
		}
		var out bytes.Buffer
		if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 74}); err != nil {
			return nil, fmt.Errorf("encode raw rgb jpeg: %w", err)
		}
		return out.Bytes(), nil
	}

	b64 := strings.TrimSpace(req.ImageBase64)
	if b64 == "" {
		return nil, errors.New("missing screenshot image payload")
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, fmt.Errorf("decode image_base64: %w", err)
	}

	mime := strings.ToLower(strings.TrimSpace(req.ImageMIME))
	if mime == "image/jpeg" || mime == "image/jpg" || (len(raw) >= 2 && raw[0] == 0xFF && raw[1] == 0xD8) {
		return raw, nil
	}

	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		// Fallback to standard generic image decoder
		img, _, err = image.Decode(bytes.NewReader(raw))
		if err != nil {
			return nil, fmt.Errorf("decode image: %w", err)
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 74}); err != nil {
		return nil, fmt.Errorf("encode jpeg: %w", err)
	}
	return out.Bytes(), nil
}

// SanitizeAndGuardSkyDiveDecision enforces coordinate clamping, UIA center snapping, and Freefall safety gates.
func SanitizeAndGuardSkyDiveDecision(dec SkyDiveStepDecision, req SkyDiveStepRequest) SkyDiveStepDecision {
	if req.SensitiveWindow {
		return SkyDiveStepDecision{
			Action:  "abort",
			Thought: "Jendela sensitif / password terdeteksi.",
			Summary: "SkyDive dihentikan otomatis demi keamanan karena jendela password atau keamanan sistem sedang aktif.",
		}
	}

	dec.Action = strings.ToLower(strings.TrimSpace(dec.Action))
	if !validSkyDiveActions[dec.Action] {
		dec.Action = "abort"
		if strings.TrimSpace(dec.Summary) == "" {
			dec.Summary = "Planner mengembalikan aksi tidak valid."
		}
	}

	// Snap to matching Windows UIA bounding center if planner referenced a UIA element ID.
	var matchedUIA *SkyDiveUIAElement
	if dec.TargetUIAID > 0 {
		for i := range req.UIAElements {
			if req.UIAElements[i].ID == dec.TargetUIAID {
				matchedUIA = &req.UIAElements[i]
				if dec.X == 0 && dec.Y == 0 {
					dec.X = matchedUIA.NX
					dec.Y = matchedUIA.NY
				}
				break
			}
		}
	}

	dec.X = clampCoord(dec.X)
	dec.Y = clampCoord(dec.Y)
	dec.X2 = clampCoord(dec.X2)
	dec.Y2 = clampCoord(dec.Y2)

	if strings.TrimSpace(dec.Thought) == "" {
		dec.Thought = "Menjalankan langkah " + dec.Action
	}

	// Freefall Irreversible Action Gate: force confirmation before destructive, payment, or external-send GUI clicks.
	isActiveInput := dec.Action == "click" || dec.Action == "double_click" || dec.Action == "right_click" || dec.Action == "type" || dec.Action == "hotkey"
	if isActiveInput {
		uiaName := ""
		if matchedUIA != nil {
			uiaName = matchedUIA.Name
		}
		riskReason := detectRiskySkyDiveIntent(dec.Thought, dec.Text, uiaName, dec.Risky)
		if riskReason != "" {
			dec.PlannedAction = dec.Action
			dec.Action = "ask_confirm"
			dec.Risky = true
			if strings.TrimSpace(dec.ConfirmReason) == "" {
				dec.ConfirmReason = riskReason
			}
		}
	}

	if dec.Action == "ask_confirm" && strings.TrimSpace(dec.PlannedAction) == "" {
		dec.PlannedAction = "click"
	}

	return dec
}

func detectRiskySkyDiveIntent(thought, text, uiaName string, modelFlag bool) string {
	combined := strings.ToLower(strings.Join([]string{thought, text, uiaName}, " "))
	riskyPatterns := []struct {
		needle string
		reason string
	}{
		{"checkout", "Aksi checkout/pembayaran membutuhkan konfirmasi Bos."},
		{"pay now", "Aksi pembayaran membutuhkan konfirmasi Bos."},
		{"bayar", "Aksi pembayaran membutuhkan konfirmasi Bos."},
		{"purchase", "Aksi pembelian membutuhkan konfirmasi Bos."},
		{"transfer", "Aksi transfer dana membutuhkan konfirmasi Bos."},
		{"delete", "Aksi menghapus data membutuhkan konfirmasi Bos."},
		{"hapus", "Aksi menghapus data membutuhkan konfirmasi Bos."},
		{"uninstall", "Aksi uninstall aplikasi membutuhkan konfirmasi Bos."},
		{"format ", "Aksi format data membutuhkan konfirmasi Bos."},
		{"send email", "Mengirim email keluar membutuhkan konfirmasi Bos."},
		{"kirim email", "Mengirim email keluar membutuhkan konfirmasi Bos."},
		{"kirim pesan", "Mengirim pesan keluar membutuhkan konfirmasi Bos."},
		{"send message", "Mengirim pesan keluar membutuhkan konfirmasi Bos."},
		{"publish", "Mempublikasikan konten membutuhkan konfirmasi Bos."},
		{"shutdown", "Mematikan perangkat membutuhkan konfirmasi Bos."},
		{"restart", "Me-restart perangkat membutuhkan konfirmasi Bos."},
		{"password", "Interaksi dengan kolom password diblokir tanpa konfirmasi Bos."},
	}
	for _, pat := range riskyPatterns {
		if strings.Contains(combined, pat.needle) {
			return pat.reason
		}
	}
	if modelFlag {
		return "Aksi sensitif ini membutuhkan konfirmasi Bos sebelum dieksekusi."
	}
	return ""
}

func clampCoord(v int) int {
	if v < 0 {
		return 0
	}
	if v > 1000 {
		return 1000
	}
	return v
}

// PlanSkyDiveStep sends the downscaled JPEG frame + Windows UIA tree + history to gemini-helium
// and returns one validated atomic GUI action.
func (s *Service) PlanSkyDiveStep(ctx context.Context, req SkyDiveStepRequest) (SkyDiveStepDecision, error) {
	if req.SensitiveWindow {
		return SanitizeAndGuardSkyDiveDecision(SkyDiveStepDecision{}, req), nil
	}
	if strings.TrimSpace(req.Goal) == "" {
		return SkyDiveStepDecision{}, errors.New("skydive goal is required")
	}
	if s.client == nil {
		return SkyDiveStepDecision{
			Action:  "abort",
			Thought: "GEMINI_API_KEY belum aktif.",
			Summary: "SkyDive membutuhkan GEMINI_API_KEY di backend Go.",
		}, nil
	}

	jpegBytes, err := PrepareSkyDiveJPEG(req)
	if err != nil {
		return SkyDiveStepDecision{}, err
	}

	uiaJSON, _ := json.Marshal(req.UIAElements)
	histJSON, _ := json.Marshal(req.History)

	prompt := fmt.Sprintf(`You are PiNiance SkyDive, a precise Windows 11 desktop GUI automation planner.
Analyze the screenshot and the foreground Windows UI Automation (UIA) element list, then decide the SINGLE BEST NEXT ACTION to achieve the user's goal.

COORDINATE SYSTEM:
- All coordinates (x, y, x2, y2) are normalized integers from 0 to 1000 where (0, 0) is top-left and (1000, 1000) is bottom-right of the primary monitor.
- Prefer exact UIA element coordinates (set target_uia_id and copy its nx, ny) whenever the target control appears in uia_elements.
- Use visual pixel estimation on the screenshot for custom canvas controls (like CapCut timeline/buttons or browser canvas) not listed in UIA.

STRICT JSON RESPONSE SCHEMA (return ONLY valid JSON, no markdown):
{
  "action": "click" | "double_click" | "right_click" | "drag" | "type" | "hotkey" | "scroll" | "wait" | "ask_confirm" | "done" | "abort",
  "planned_action": "click" | "type" | "hotkey" (only when action == "ask_confirm"),
  "target_uia_id": 0,
  "x": 500,
  "y": 500,
  "x2": 0,
  "y2": 0,
  "text": "text to type OR hotkey combo like ctrl+s, enter, alt+tab, ctrl+l, escape",
  "scroll_delta": 0,
  "thought": "short Indonesian status max 9 words shown on cursor badge",
  "risky": false,
  "confirm_reason": "Indonesian reason if risky is true",
  "summary": "short Indonesian completion/failure summary when action is done or abort"
}

RULES:
1. If the goal is ALREADY visually satisfied on screen, return action="done" with a concise Indonesian summary.
2. If screen_changed is false after a click/hotkey, DO NOT blindly repeat the exact same coordinate; try an alternative button, scroll, hotkey, or return action="abort" with an honest explanation.
3. For scroll: positive scroll_delta scrolls UP (e.g. 360), negative scrolls DOWN (e.g. -360). Position cursor (x, y) inside the scrollable pane first.
4. For type: click the input field first if not already focused, OR if focused, emit action="type" with text.
5. SAFETY: Set action="ask_confirm" and risky=true BEFORE any payment/checkout, file deletion, sending emails/messages, publishing posts, uninstalling software, or entering passwords. Never guess passwords.
6. Never click PiNiance's own corner overlay HUD card or top-center floating Stop Bar.

MATCHED PLAYBOOK SKILLS (follow these shortcuts/workflows when applicable):
%s

USER HABITS & WORKFLOW PREFERENCES:
%s

CURRENT STATE:
- Goal: %s
- Step: %d / %d
- Active Window: %s
- Previous Step Changed Screen: %v
- Recent History: %s
- UIA Interactive Elements: %s`,
		req.MatchedSkills, strings.Join(req.CoreMemories, "\n"),
		req.Goal, req.Step, req.MaxSteps, req.ActiveWindow, req.ScreenChanged, string(histJSON), string(uiaJSON),
	)

	parts := []*genai.Part{
		{Text: prompt},
		{InlineData: &genai.Blob{Data: jpegBytes, MIMEType: "image/jpeg"}},
	}
	contents := []*genai.Content{{Parts: parts}}
	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		Temperature:      genai.Ptr[float32](0.1),
	}

	resp, modelUsed, err := s.generateWithFallback(ctx, contents, cfg)
	if err != nil {
		return SkyDiveStepDecision{}, fmt.Errorf("gemini skydive plan failed: %w", err)
	}

	raw := strings.TrimSpace(resp.Text())
	raw = strings.TrimPrefix(raw, "```json")
	raw = strings.TrimPrefix(raw, "```")
	raw = strings.TrimSuffix(raw, "```")
	raw = strings.TrimSpace(raw)

	var dec SkyDiveStepDecision
	if err := json.Unmarshal([]byte(raw), &dec); err != nil {
		return SkyDiveStepDecision{
			Action:    "abort",
			Thought:   "Respons vision planner tidak valid.",
			Summary:   "Planner gagal membaca format langkah layar, silakan ulangi Bos.",
			ModelUsed: modelUsed,
		}, nil
	}

	out := SanitizeAndGuardSkyDiveDecision(dec, req)
	out.ModelUsed = modelUsed
	return out, nil
}
