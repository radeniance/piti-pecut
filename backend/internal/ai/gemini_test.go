package ai

import (
	"context"
	"testing"
	"time"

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

	gymCls, err := svc.ClassifyCalendarEvent(context.Background(), "Gym Push Day", "Chest workout", "Gym", time.Now().Add(2*time.Hour))
	if err != nil || gymCls.ShouldTrack {
		t.Fatalf("expected casual gym event not to track, got %+v (err=%v)", gymCls, err)
	}

	labCls, err := svc.ClassifyCalendarEvent(context.Background(), "Praktikum SAP S4H00", "Lab ERP", "TULT", time.Now().Add(2*time.Hour))
	if err != nil || !labCls.ShouldTrack || labCls.Urgency != "URGENT" {
		t.Fatalf("expected praktikum event to track as URGENT, got %+v (err=%v)", labCls, err)
	}

	examCls, err := svc.ClassifyCalendarEvent(context.Background(), "UTS Sistem Enterprise", "Ruang 301", "Telkom University", time.Now().Add(3*time.Hour))
	if err != nil || !examCls.ShouldTrack || examCls.Urgency != "CRITICAL" {
		t.Fatalf("expected UTS exam to track as CRITICAL, got %+v (err=%v)", examCls, err)
	}
}
