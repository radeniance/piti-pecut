package ai

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestPrepareSkyDiveJPEG_RawRGBAndPNG(t *testing.T) {
	// 1. Raw 4x4 RGB -> JPEG
	rgb := make([]byte, 4*4*3)
	for i := 0; i < len(rgb); i += 3 {
		rgb[i] = 238   // Sakura Pink R
		rgb[i+1] = 107 // G
		rgb[i+2] = 152 // B
	}
	rawReq := SkyDiveStepRequest{
		RawRGBBase64: base64.StdEncoding.EncodeToString(rgb),
		ImageWidth:   4,
		ImageHeight:  4,
	}
	jpgBytes, err := PrepareSkyDiveJPEG(rawReq)
	if err != nil {
		t.Fatalf("PrepareSkyDiveJPEG raw rgb failed: %v", err)
	}
	if len(jpgBytes) < 10 || jpgBytes[0] != 0xFF || jpgBytes[1] != 0xD8 {
		t.Fatalf("expected valid JPEG header, got len=%d", len(jpgBytes))
	}
	if _, err := jpeg.Decode(bytes.NewReader(jpgBytes)); err != nil {
		t.Fatalf("produced JPEG failed decode: %v", err)
	}

	// 2. PNG -> JPEG
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(1, 1, color.RGBA{R: 62, G: 180, B: 212, A: 255})
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatalf("encode test png: %v", err)
	}
	pngReq := SkyDiveStepRequest{
		ImageBase64: base64.StdEncoding.EncodeToString(pngBuf.Bytes()),
		ImageMIME:   "image/png",
	}
	jpgFromPNG, err := PrepareSkyDiveJPEG(pngReq)
	if err != nil {
		t.Fatalf("PrepareSkyDiveJPEG png failed: %v", err)
	}
	if _, err := jpeg.Decode(bytes.NewReader(jpgFromPNG)); err != nil {
		t.Fatalf("produced JPEG from PNG failed decode: %v", err)
	}
}

func TestSanitizeAndGuardSkyDiveDecision_RiskyDowngrade(t *testing.T) {
	req := SkyDiveStepRequest{
		Goal: "Checkout keranjang belanja",
		UIAElements: []SkyDiveUIAElement{
			{ID: 7, Role: "Button", Name: "Bayar Sekarang Rp150.000", NX: 820, NY: 910},
			{ID: 8, Role: "Button", Name: "Export Video", NX: 940, NY: 55},
		},
	}

	riskyClick := SanitizeAndGuardSkyDiveDecision(SkyDiveStepDecision{
		Action:      "click",
		TargetUIAID: 7,
		X:           820,
		Y:           910,
		Thought:     "Klik tombol bayar sekarang",
		Risky:       false,
	}, req)

	if riskyClick.Action != "ask_confirm" || !riskyClick.Risky || riskyClick.PlannedAction != "click" {
		t.Fatalf("expected risky payment click to downgrade to ask_confirm, got %+v", riskyClick)
	}

	safeClick := SanitizeAndGuardSkyDiveDecision(SkyDiveStepDecision{
		Action:      "click",
		TargetUIAID: 8,
		Thought:     "Klik tombol Export Video",
		Risky:       false,
	}, req)
	if safeClick.Action != "click" || safeClick.X != 940 || safeClick.Y != 55 {
		t.Fatalf("expected safe click snapped to UIA (940,55), got %+v", safeClick)
	}
}

func TestSanitizeAndGuardSkyDiveDecision_SensitiveWindowAbortAndClamp(t *testing.T) {
	aborted := SanitizeAndGuardSkyDiveDecision(SkyDiveStepDecision{
		Action: "click",
		X:      500,
		Y:      500,
	}, SkyDiveStepRequest{SensitiveWindow: true})
	if aborted.Action != "abort" {
		t.Fatalf("expected sensitive window to force abort, got %+v", aborted)
	}

	clamped := SanitizeAndGuardSkyDiveDecision(SkyDiveStepDecision{
		Action: "click",
		X:      -20,
		Y:      1500,
	}, SkyDiveStepRequest{})
	if clamped.X != 0 || clamped.Y != 1000 {
		t.Fatalf("expected coordinates clamped to [0,1000], got (%d,%d)", clamped.X, clamped.Y)
	}
}

func TestSanitizeReflectedMemoriesAndQuotaDetector(t *testing.T) {
	items := sanitizeReflectedMemories([]ReflectedMemory{
		{Key: " GitHub Repo Pref ", Category: "workflow", Content: "Use google_search + open_url for public repos", Tier: "core", Confidence: 92},
		{Key: "", Category: "fact", Content: "should drop empty key"},
		{Key: "invalid_cat", Category: "nonsense", Content: "Still valid fact", Tier: "weird", Confidence: 0},
	})
	if len(items) != 2 {
		t.Fatalf("expected 2 sanitized memories, got %d", len(items))
	}
	if items[0].Key != "github_repo_pref" || items[0].Category != "workflow" {
		t.Fatalf("unexpected first sanitized memory: %+v", items[0])
	}
	if items[1].Category != "fact" || items[1].Tier != "core" || items[1].Confidence != 80 {
		t.Fatalf("expected defaults for invalid category/tier/confidence, got %+v", items[1])
	}
}
