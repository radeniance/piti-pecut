package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/radeniance/piti-pecut/backend/internal/domain"
	"google.golang.org/genai"
)

// ErrAllModelsQuotaExhausted signals callers (like Desktop SkyDive) to switch to local agy.exe Pro fallback.
var ErrAllModelsQuotaExhausted = errors.New("all AI Studio models exhausted free-tier quota (HTTP 429)")

// FallbackModels returns the empirically ordered Rp0 model cascade (fast high-RPD Flash-Lite first,
// then configured classifier model, then secondary Flash-Lite bucket).
func (s *Service) FallbackModels() []string {
	raw := []string{
		"gemini-3.5-flash-lite",
		strings.TrimSpace(s.cfg.GeminiClassifierModel),
		"gemini-3.1-flash-lite",
	}
	seen := make(map[string]bool)
	var out []string
	for _, m := range raw {
		if m != "" && !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

func isQuotaOrTransientErr(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "429") ||
		strings.Contains(lower, "resource_exhausted") ||
		strings.Contains(lower, "quota") ||
		strings.Contains(lower, "rate limit") ||
		strings.Contains(lower, "deadline exceeded") ||
		strings.Contains(lower, "503") ||
		strings.Contains(lower, "unavailable")
}

// generateWithFallback executes GenerateContent across the multi-model cascade so a single 20-RPD
// exhaustion on gemini-helium never breaks SkyDive, reflection, or background triage.
func (s *Service) generateWithFallback(
	ctx context.Context,
	contents []*genai.Content,
	cfg *genai.GenerateContentConfig,
) (*genai.GenerateContentResponse, string, error) {
	if s.client == nil {
		return nil, "", errors.New("GEMINI_API_KEY is not configured")
	}
	models := s.FallbackModels()
	var lastErr error
	allQuota := true
	for _, model := range models {
		resp, err := s.client.Models.GenerateContent(ctx, model, contents, cfg)
		if err == nil && resp != nil {
			return resp, model, nil
		}
		lastErr = err
		if !isQuotaOrTransientErr(err) {
			allQuota = false
			break
		}
	}
	if allQuota && lastErr != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrAllModelsQuotaExhausted, lastErr)
	}
	return nil, "", lastErr
}

// ReflectionRequest carries recent conversation transcripts and tool logs for Hermes-Lite auto-learning.
type ReflectionRequest struct {
	Transcript   []string            `json:"transcript"`
	RecentLogs   []string            `json:"recent_logs"`
	ExistingCore []domain.UserMemory `json:"-"`
}

type ReflectedMemory struct {
	Key        string `json:"key"`
	Category   string `json:"category"` // profile | habit | preference | workflow | fact
	Content    string `json:"content"`
	Tier       string `json:"tier"` // core | archive
	Confidence int    `json:"confidence"`
}

type ReflectedSkill struct {
	Slug     string   `json:"slug"`
	Name     string   `json:"name"`
	Triggers []string `json:"triggers"`
	Body     string   `json:"body"`
}

type ReflectionResult struct {
	Memories     []ReflectedMemory `json:"memories"`
	LearnedSkill *ReflectedSkill   `json:"learned_skill,omitempty"`
	Summary      string            `json:"summary"`
	ModelUsed    string            `json:"model_used,omitempty"`
}

// ReflectSession implements the Hermes-Lite closed learning loop: analyzes natural speech + tool logs
// after a session ends and silently distills durable habits, preferences, and internal tool playbooks
// WITHOUT requiring the user to ever say "remember this" or mention internal tool names.
func (s *Service) ReflectSession(ctx context.Context, req ReflectionRequest) (ReflectionResult, error) {
	if len(req.Transcript) == 0 && len(req.RecentLogs) == 0 {
		return ReflectionResult{Summary: "Tidak ada interaksi baru untuk direfleksikan."}, nil
	}
	if s.client == nil {
		return ReflectionResult{Summary: "Reflection dilewati (GEMINI_API_KEY belum aktif)."}, nil
	}

	var coreLines []string
	for _, m := range req.ExistingCore {
		coreLines = append(coreLines, fmt.Sprintf("- [%s|%s] %s", m.Key, m.Category, m.Content))
	}

	prompt := fmt.Sprintf(`You are PiNiance's Hermes-Lite Background Learning Loop.
Inspect the recent natural conversation transcript and system action logs between Bos (a Telkom University student) and PiNiance.
Extract ONLY durable, genuinely useful long-term facts, habits, preferences, or workflow corrections that will make PiNiance smarter in future sessions.

CRITICAL RULES:
1. Bos speaks naturally and will NOT mention internal tool names (like open_url, google_search, browser_pilot, skydive_gui, delegate_to_antigravity). YOU must translate his natural preferences/corrections into crisp, actionable rules!
   Example: If Bos says "jangan klik-klik manual kalau cari repo orang, langsung cari linknya aja", extract memory key="github_repo_lookup_pref" category="workflow" content="Untuk cari/buka repo GitHub publik, gunakan google_search + open_url langsung (jangan pakai SkyDive klik manual)."
2. DO NOT store one-off ephemeral chatter (e.g. "tadi bilang halo", "tadi main lagu 1x"). Store durable patterns, recurring repos/people/apps, schedule habits, or explicit/implicit corrections.
3. Reuse existing memory keys when updating/refining an existing fact so memories merge cleanly instead of duplicating.
4. Only emit "learned_skill" if there is a clear reusable multi-step workflow or correction worth saving as a Markdown playbook. Otherwise set "learned_skill": null.
5. Return strict JSON matching this schema (no markdown fences):
{
  "memories": [
    {
      "key": "snake_case_slug",
      "category": "profile" | "habit" | "preference" | "workflow" | "fact",
      "content": "Concise Indonesian/English fact max 22 words",
      "tier": "core" | "archive",
      "confidence": 85
    }
  ],
  "learned_skill": null OR {
    "slug": "short-kebab-slug",
    "name": "Readable Playbook Title",
    "triggers": ["keyword1", "keyword2"],
    "body": "Concise bulleted SOP in Markdown (max 6 bullets)"
  },
  "summary": "Short Indonesian summary of what was learned (or 'Tidak ada pola baru')."
}

EXISTING CORE MEMORIES:
%s

RECENT TRANSCRIPT:
%s

RECENT TOOL LOGS:
%s`,
		strings.Join(coreLines, "\n"),
		strings.Join(req.Transcript, "\n"),
		strings.Join(req.RecentLogs, "\n"),
	)

	cfg := &genai.GenerateContentConfig{
		ResponseMIMEType: "application/json",
		Temperature:      genai.Ptr[float32](0.15),
	}
	resp, modelUsed, err := s.generateWithFallback(ctx, genai.Text(prompt), cfg)
	if err != nil {
		return ReflectionResult{}, fmt.Errorf("reflect session failed: %w", err)
	}

	raw := strings.TrimSpace(resp.Text())
	raw = strings.TrimPrefix(raw, "```json")
	raw = strings.TrimPrefix(raw, "```")
	raw = strings.TrimSuffix(raw, "```")
	raw = strings.TrimSpace(raw)

	var out ReflectionResult
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return ReflectionResult{Summary: "Format refleksi tidak valid, dilewati."}, nil
	}
	out.ModelUsed = modelUsed
	out.Memories = sanitizeReflectedMemories(out.Memories)
	return out, nil
}

func sanitizeReflectedMemories(items []ReflectedMemory) []ReflectedMemory {
	validCats := map[string]bool{
		"profile": true, "habit": true, "preference": true, "workflow": true, "fact": true,
	}
	var out []ReflectedMemory
	for _, it := range items {
		key := strings.ToLower(strings.TrimSpace(it.Key))
		key = strings.ReplaceAll(key, " ", "_")
		content := strings.TrimSpace(it.Content)
		if key == "" || content == "" {
			continue
		}
		if len(key) > 64 {
			key = key[:64]
		}
		if len(content) > 280 {
			content = content[:280]
		}
		cat := strings.ToLower(strings.TrimSpace(it.Category))
		if !validCats[cat] {
			cat = "fact"
		}
		tier := strings.ToLower(strings.TrimSpace(it.Tier))
		if tier != "core" && tier != "archive" {
			tier = "core"
		}
		conf := it.Confidence
		if conf <= 0 || conf > 100 {
			conf = 80
		}
		out = append(out, ReflectedMemory{
			Key:        key,
			Category:   cat,
			Content:    content,
			Tier:       tier,
			Confidence: conf,
		})
		if len(out) >= 6 {
			break
		}
	}
	return out
}
