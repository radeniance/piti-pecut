package memory

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSkillBook_MatchAndUpsertLearnedSkill(t *testing.T) {
	dir := t.TempDir()
	starter := "---\nname: GitHub Fast Nav\ntriggers: github, repo, repository\n---\nUse google_search + open_url for public repos.\n"
	if err := os.WriteFile(filepath.Join(dir, "github-navigation.md"), []byte(starter), 0o644); err != nil {
		t.Fatal(err)
	}
	capcut := "---\nname: CapCut Edit\ntriggers: capcut, timeline, export\n---\nUse ctrl+b to split clips.\n"
	if err := os.WriteFile(filepath.Join(dir, "capcut-editing.md"), []byte(capcut), 0o644); err != nil {
		t.Fatal(err)
	}

	book := NewSkillBook(dir)
	matched := book.Match("buka repository github zalfaarel", "Google Chrome", 2)
	if len(matched) != 1 || matched[0].Slug != "github-navigation" {
		t.Fatalf("expected progressive disclosure to match only github-navigation, got %+v", matched)
	}

	learned, err := book.UpsertLearnedSkill("discord voice", "Discord Quick Routing", []string{"discord", "voice channel"}, "Always confirm before joining public voice channels.")
	if err != nil {
		t.Fatalf("UpsertLearnedSkill failed: %v", err)
	}
	if !learned.Learned || !strings.HasPrefix(learned.Slug, "learned-") {
		t.Fatalf("expected learned-* prefix, got %+v", learned)
	}

	matched2 := book.Match("masuk voice channel discord", "Discord", 2)
	if len(matched2) != 1 || matched2[0].Slug != "learned-discord-voice" {
		t.Fatalf("expected learned skill match, got %+v", matched2)
	}

	if err := book.DeleteLearnedSkill("github-navigation"); err == nil {
		t.Fatal("expected built-in starter skill deletion to be blocked")
	}
	if err := book.DeleteLearnedSkill(learned.Slug); err != nil {
		t.Fatalf("expected learned skill deletion to succeed: %v", err)
	}
}
