package ai

import (
	"context"
	"testing"

	"github.com/radeniance/piti-pecut/backend/internal/config"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

func TestDetectTone(t *testing.T) {
	if got := DetectTone("dosen.erp@telkomuniversity.ac.id", "Revisi BAB 2"); got != domain.ToneFormalAcademic {
		t.Fatalf("expected FORMAL_ACADEMIC, got %s", got)
	}
	if got := DetectTone("hr@startup.io", "Technical Interview Schedule"); got != domain.ToneFormalBusiness {
		t.Fatalf("expected FORMAL_BUSINESS, got %s", got)
	}
	if got := DetectTone("budi.teman@gmail.com", "Nongkrong habis gym?"); got != domain.ToneCasualPolite {
		t.Fatalf("expected CASUAL_POLITE, got %s", got)
	}
}

func TestClassifyAndDraftFallback(t *testing.T) {
	svc, err := NewService(context.Background(), &config.Config{
		GeminiClassifierModel: "gemini-helium",
	})
	if err != nil {
		t.Fatal(err)
	}

	crit, err := svc.ClassifyEmail(context.Background(), "notifications@vercel.com", "Deployment failed", "Build error on main")
	if err != nil || crit.Urgency != "CRITICAL" {
		t.Fatalf("expected CRITICAL, got %+v (err=%v)", crit, err)
	}

	tone, body, err := svc.DraftAdaptiveReply(context.Background(), "dosen@telkomuniversity.ac.id", "Revisi BAB 2", "Mohon revisi", "bilang lagi otw pulang dan malam ini beres")
	if err != nil || tone != domain.ToneFormalAcademic || body == "" {
		t.Fatalf("unexpected draft result: tone=%s body=%q err=%v", tone, body, err)
	}
}
