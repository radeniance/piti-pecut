"""Command router connecting spoken/typed utterances to PiNiance Brain, local browser, and Antigravity."""

from dataclasses import dataclass
import json
import re
from typing import Callable, Optional
import urllib.request
import webbrowser

from .config import AgentConfig
from .security import SecurityDecision, evaluate_command_policy


@dataclass
class DispatchResult:
    status: str  # "executed" | "blocked_confirm" | "dispatched_antigravity" | "error"
    hud_phase: str
    message: str
    tool_trace: str = ""
    opened_url: Optional[str] = None


_HOME_PATTERNS = re.compile(
    r"\b(dah nyampe|udah nyampe|sudah nyampe|nyampe rumah|nyampe kos|sampai rumah|i'?m home|home now)\b",
    re.IGNORECASE,
)

_SAFE_MEET_URL = re.compile(r"^https://(meet\.google\.com|[\w.-]*zoom\.us|teams\.microsoft\.com)/")


class CommandRouter:
    def __init__(
        self,
        cfg: AgentConfig,
        open_url_fn: Callable[[str], bool] = webbrowser.open,
        http_post_fn: Optional[Callable[[str, dict, dict], tuple[int, dict]]] = None,
    ) -> None:
        self.cfg = cfg
        self._open_url = open_url_fn
        self._http_post = http_post_fn or self._default_http_post

    def route(self, utterance: str, confirmed: bool = False) -> DispatchResult:
        cleaned = self._strip_wake_phrase(utterance)
        if not cleaned:
            return DispatchResult(
                status="executed",
                hud_phase="LISTENING",
                message="Iya Mandor, PiNiance denger kok. Mau suruh apa?",
            )

        # 1. Enforce PRD Section 3.5 security boundaries
        policy = evaluate_command_policy(cleaned)
        if policy.decision == SecurityDecision.CONFIRMATION_GATED and not confirmed:
            return DispatchResult(
                status="blocked_confirm",
                hud_phase="CONFIRM GATE",
                message=f"Ditahan dulu! {policy.reason}",
                tool_trace=f"BLOCKED [CONFIRMATION-GATED]: {cleaned}",
            )

        # 2. Fast local path: "Oy PiNiance, dah nyampe!" (OTW -> HOME -> auto-open Meet)
        if _HOME_PATTERNS.search(cleaned):
            return self._handle_arrived_home()

        # 3. Complex agentic workflow -> dispatch to local Antigravity ConversationService
        return self._dispatch_antigravity(cleaned)

    def handle_brain_event(self, event: dict) -> Optional[DispatchResult]:
        """Reacts to real-time WebSocket events pushed by PiNiance Brain."""
        etype = event.get("type")
        payload = event.get("payload") or {}
        if etype == "open_meeting_url":
            url = str(payload.get("meeting_url", "")).strip()
            title = str(payload.get("title", "Meeting"))
            if url and _SAFE_MEET_URL.match(url):
                self._open_url(url)
                return DispatchResult(
                    status="executed",
                    hud_phase="SPEAKING",
                    message=f"Oke sip, nih aku bukain link Meet buat {title}!",
                    tool_trace=f'AUTO-ALLOWED: open_url("{url}")',
                    opened_url=url,
                )
        if etype == "delegate_antigravity":
            task = str(payload.get("task", "")).strip()
            confirmed = bool(payload.get("confirmed", False))
            if task:
                return self.route(task, confirmed=confirmed)
        return None

    def _handle_arrived_home(self) -> DispatchResult:
        url = f"{self.cfg.brain_base_url}/api/presence"
        headers = {
            "Content-Type": "application/json",
            "X-PiNiance-Secret": self.cfg.brain_api_secret,
        }
        try:
            code, data = self._http_post(url, headers, {"state": "HOME"})
            if code >= 300:
                return DispatchResult(
                    status="error",
                    hud_phase="ERROR",
                    message=f"Gagal update state HOME ke Brain (HTTP {code}).",
                )
            meeting = data.get("active_meeting") or {}
            meet_url = str(meeting.get("meeting_url", "")).strip()
            if meet_url and _SAFE_MEET_URL.match(meet_url):
                self._open_url(meet_url)
                return DispatchResult(
                    status="executed",
                    hud_phase="SPEAKING",
                    message=f"Welcome back Mandor! Nih aku bukain link Meet buat {meeting.get('title', 'meeting kamu')}.",
                    tool_trace=f'EXEC [AUTO-ALLOWED]: open_url("{meet_url}")',
                    opened_url=meet_url,
                )
            return DispatchResult(
                status="executed",
                hud_phase="SPEAKING",
                message="Welcome back Mandor! Status udah di-set ke HOME, nggak ada link Meet aktif saat ini.",
                tool_trace="POST /api/presence -> HOME",
            )
        except Exception as exc:
            return DispatchResult(
                status="error",
                hud_phase="ERROR",
                message=f"PiNiance Brain offline atau tidak terjangkau: {exc}",
            )

    def _dispatch_antigravity(self, prompt: str) -> DispatchResult:
        if not self.cfg.antigravity_ls_address or not self.cfg.antigravity_csrf_token:
            return DispatchResult(
                status="dispatched_antigravity",
                hud_phase="THINKING",
                message=f'Perintah diterima: "{prompt}". Set ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN untuk auto-spawn chat Antigravity.',
                tool_trace=f'LOCAL_QUEUE: "{prompt}"',
            )

        endpoint = f"http://{self.cfg.antigravity_ls_address}/product.v1.ConversationService/CreateConversation"
        headers = {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": self.cfg.antigravity_csrf_token,
        }
        payload = {
            "title": f"PiNiance Voice: {prompt[:48]}",
            "model": "flash",
            "tags": ["piniance-voice"],
            "prompt": [{"text": prompt}],
        }
        try:
            code, data = self._http_post(endpoint, headers, payload)
            if code >= 300:
                return DispatchResult(
                    status="error",
                    hud_phase="ERROR",
                    message=f"Gagal dispatch ke Antigravity ConversationService (HTTP {code}).",
                )
            conv_id = (data.get("conversation") or {}).get("id", "created")
            return DispatchResult(
                status="dispatched_antigravity",
                hud_phase="THINKING",
                message=f'Sip, udah aku lempar ke Antigravity: "{prompt}"',
                tool_trace=f"ConversationService.CreateConversation -> {conv_id}",
            )
        except Exception as exc:
            return DispatchResult(
                status="error",
                hud_phase="ERROR",
                message=f"Antigravity bridge error: {exc}",
            )

    def _strip_wake_phrase(self, text: str) -> str:
        t = text.strip()
        lower = t.lower()
        for prefix in [self.cfg.wake_phrase, "oy piniance", "hey piniance", "piniance"]:
            if prefix and lower.startswith(prefix):
                t = t[len(prefix):].lstrip(" ,:!?-")
                break
        return t.strip()

    @staticmethod
    def _default_http_post(url: str, headers: dict, payload: dict) -> tuple[int, dict]:
        raw = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=raw, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(body) if body else {}
