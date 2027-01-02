package memory

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// PlaybookSkill represents one inspectable Markdown procedure in skills/*.md (Hermes-style).
type PlaybookSkill struct {
	Slug     string   `json:"slug"`
	Name     string   `json:"name"`
	Triggers []string `json:"triggers"`
	Body     string   `json:"body"`
	Learned  bool     `json:"learned"`
	FilePath string   `json:"file_path"`
}

// SkillBook loads, matches (Progressive Disclosure), and writes inspectable Markdown skills.
type SkillBook struct {
	dir string
}

var slugSanitizer = regexp.MustCompile(`[^a-z0-9-]+`)

// ResolveSkillsDir locates the workspace skills/ directory cleanly from backend/ or repo root.
func ResolveSkillsDir(explicit string) string {
	candidates := []string{}
	if strings.TrimSpace(explicit) != "" {
		candidates = append(candidates, strings.TrimSpace(explicit))
	}
	if envDir := strings.TrimSpace(os.Getenv("PINIANCE_SKILLS_DIR")); envDir != "" {
		candidates = append(candidates, envDir)
	}
	candidates = append(candidates, "../skills", "./skills", `d:\DATA CODING\piti-pecut\skills`)

	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			if abs, err := filepath.Abs(c); err == nil {
				return abs
			}
			return c
		}
	}
	// Default writable path next to backend/
	abs, err := filepath.Abs("../skills")
	if err == nil {
		return abs
	}
	return "../skills"
}

func NewSkillBook(dir string) *SkillBook {
	return &SkillBook{dir: ResolveSkillsDir(dir)}
}

func (b *SkillBook) Dir() string {
	return b.dir
}

// List returns all valid Markdown playbooks in skills/*.md sorted by name.
func (b *SkillBook) List() ([]PlaybookSkill, error) {
	entries, err := os.ReadDir(b.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []PlaybookSkill{}, nil
		}
		return nil, err
	}
	var out []PlaybookSkill
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".md") {
			continue
		}
		full := filepath.Join(b.dir, entry.Name())
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		slug := strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name()))
		skill := ParseSkillMarkdown(slug, full, string(raw))
		if strings.TrimSpace(skill.Body) != "" {
			out = append(out, skill)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// Match returns at most maxCount playbooks matching keywords in query and activeWindow (Progressive Disclosure).
func (b *SkillBook) Match(query, activeWindow string, maxCount int) []PlaybookSkill {
	if maxCount <= 0 {
		maxCount = 2
	}
	all, err := b.List()
	if err != nil || len(all) == 0 {
		return nil
	}
	haystack := strings.ToLower(query + " " + activeWindow)
	type scored struct {
		skill PlaybookSkill
		score int
	}
	var hits []scored
	for _, s := range all {
		sc := 0
		for _, trig := range s.Triggers {
			t := strings.ToLower(strings.TrimSpace(trig))
			if t != "" && strings.Contains(haystack, t) {
				sc += 2
			}
		}
		if strings.Contains(haystack, strings.ToLower(s.Slug)) {
			sc += 2
		}
		if sc > 0 {
			hits = append(hits, scored{skill: s, score: sc})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].skill.Learned && !hits[j].skill.Learned
	})
	if len(hits) > maxCount {
		hits = hits[:maxCount]
	}
	out := make([]PlaybookSkill, 0, len(hits))
	for _, h := range hits {
		out = append(out, h.skill)
	}
	return out
}

// FormatMatchedForPrompt renders matched skills compactly so system prompts stay lean.
func FormatMatchedForPrompt(skills []PlaybookSkill) string {
	if len(skills) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, s := range skills {
		sb.WriteString("### Skill: ")
		sb.WriteString(s.Name)
		sb.WriteString("\n")
		body := strings.TrimSpace(s.Body)
		if len(body) > 900 {
			body = body[:900] + "..."
		}
		sb.WriteString(body)
		sb.WriteString("\n\n")
	}
	return strings.TrimSpace(sb.String())
}

// UpsertLearnedSkill writes or updates an inspectable skills/learned-<slug>.md playbook from the Hermes reflection loop.
func (b *SkillBook) UpsertLearnedSkill(slug, name string, triggers []string, body string) (PlaybookSkill, error) {
	cleanSlug := SanitizeSlug(slug)
	if cleanSlug == "" {
		return PlaybookSkill{}, fmt.Errorf("invalid skill slug")
	}
	if !strings.HasPrefix(cleanSlug, "learned-") {
		cleanSlug = "learned-" + cleanSlug
	}
	if err := os.MkdirAll(b.dir, 0o755); err != nil {
		return PlaybookSkill{}, err
	}
	cleanName := strings.TrimSpace(name)
	if cleanName == "" {
		cleanName = cleanSlug
	}
	var cleanTriggers []string
	seen := make(map[string]bool)
	for _, t := range triggers {
		v := strings.ToLower(strings.TrimSpace(t))
		if v != "" && !seen[v] {
			seen[v] = true
			cleanTriggers = append(cleanTriggers, v)
		}
	}
	content := fmt.Sprintf("---\nname: %s\ntriggers: %s\n---\n%s\n",
		cleanName,
		strings.Join(cleanTriggers, ", "),
		strings.TrimSpace(body),
	)
	fullPath := filepath.Join(b.dir, cleanSlug+".md")
	if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
		return PlaybookSkill{}, err
	}
	return ParseSkillMarkdown(cleanSlug, fullPath, content), nil
}

// DeleteLearnedSkill safely removes only learned-*.md playbooks (protects built-in starter skills).
func (b *SkillBook) DeleteLearnedSkill(slug string) error {
	clean := SanitizeSlug(slug)
	if !strings.HasPrefix(clean, "learned-") {
		return fmt.Errorf("only learned-* skills can be deleted via API")
	}
	full := filepath.Join(b.dir, clean+".md")
	if err := os.Remove(full); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func SanitizeSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", "-")
	s = strings.ReplaceAll(s, " ", "-")
	s = slugSanitizer.ReplaceAllString(s, "")
	s = strings.Trim(s, "-")
	if len(s) > 48 {
		s = s[:48]
	}
	return s
}

func ParseSkillMarkdown(slug, path, raw string) PlaybookSkill {
	skill := PlaybookSkill{
		Slug:     slug,
		Name:     slug,
		Learned:  strings.HasPrefix(strings.ToLower(slug), "learned-"),
		FilePath: path,
	}
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\r\n", "\n"))
	if strings.HasPrefix(trimmed, "---\n") {
		rest := trimmed[4:]
		if idx := strings.Index(rest, "\n---\n"); idx >= 0 {
			header := rest[:idx]
			skill.Body = strings.TrimSpace(rest[idx+5:])
			for _, line := range strings.Split(header, "\n") {
				k, v, ok := strings.Cut(line, ":")
				if !ok {
					continue
				}
				k = strings.ToLower(strings.TrimSpace(k))
				v = strings.TrimSpace(v)
				switch k {
				case "name":
					if v != "" {
						skill.Name = v
					}
				case "triggers":
					for _, t := range strings.Split(v, ",") {
						ct := strings.ToLower(strings.TrimSpace(t))
						if ct != "" {
							skill.Triggers = append(skill.Triggers, ct)
						}
					}
				}
			}
			return skill
		}
	}
	skill.Body = trimmed
	return skill
}
