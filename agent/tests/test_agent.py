import unittest

from piniance_agent.config import AgentConfig
from piniance_agent.router import CommandRouter
from piniance_agent.security import SecurityDecision, evaluate_command_policy


def make_cfg() -> AgentConfig:
    return AgentConfig(
        brain_base_url="http://localhost:8080",
        brain_api_secret="test-secret",
        wake_phrase="oy piniance",
        hotkey="ctrl+shift+p",
        whisper_model="small",
        whisper_device="cpu",
        whisper_initial_prompt="PiNiance",
        hud_port=8765,
        antigravity_ls_address="127.0.0.1:5387",
        antigravity_csrf_token="csrf-test",
    )


class TestPiNianceLaptopAgent(unittest.TestCase):
    def test_security_boundaries(self) -> None:
        self.assertEqual(
            evaluate_command_policy("cek modul praktikum S4H00 di LMS").decision,
            SecurityDecision.AUTO_ALLOWED,
        )
        self.assertEqual(
            evaluate_command_policy("hapus folder temp sekarang").decision,
            SecurityDecision.CONFIRMATION_GATED,
        )
        self.assertEqual(
            evaluate_command_policy("kirim email ke dosen sekarang").decision,
            SecurityDecision.CONFIRMATION_GATED,
        )
        self.assertEqual(
            evaluate_command_policy("shutdown laptop").decision,
            SecurityDecision.CONFIRMATION_GATED,
        )

    def test_arrived_home_auto_opens_meet(self) -> None:
        opened = []

        def fake_post(url: str, headers: dict, payload: dict):
            self.assertTrue(url.endswith("/api/presence"))
            self.assertEqual(payload, {"state": "HOME"})
            return 200, {
                "active_meeting": {
                    "title": "[PECUT] Sync ERP",
                    "meeting_url": "https://meet.google.com/abc-defg-hij",
                }
            }

        router = CommandRouter(make_cfg(), open_url_fn=lambda u: opened.append(u) or True, http_post_fn=fake_post)
        res = router.route("Oy PiNiance, dah nyampe nih!")
        self.assertEqual(res.status, "executed")
        self.assertEqual(opened, ["https://meet.google.com/abc-defg-hij"])

    def test_destructive_command_blocked_without_confirmation(self) -> None:
        router = CommandRouter(make_cfg(), open_url_fn=lambda _: True, http_post_fn=lambda *_: (200, {}))
        res = router.route("Oy PiNiance, hapus folder downloads")
        self.assertEqual(res.status, "blocked_confirm")
        self.assertEqual(res.hud_phase, "CONFIRM GATE")

    def test_complex_command_dispatches_to_antigravity(self) -> None:
        captured = {}

        def fake_post(url: str, headers: dict, payload: dict):
            captured["url"] = url
            captured["payload"] = payload
            return 200, {"conversation": {"id": "conv-123"}}

        router = CommandRouter(make_cfg(), open_url_fn=lambda _: True, http_post_fn=fake_post)
        res = router.route("Oy PiNiance, cek LMS S4H00 dan buatin shortcut Drive")
        self.assertEqual(res.status, "dispatched_antigravity")
        self.assertIn("CreateConversation", captured["url"])
        self.assertIn("conv-123", res.tool_trace)


if __name__ == "__main__":
    unittest.main()
