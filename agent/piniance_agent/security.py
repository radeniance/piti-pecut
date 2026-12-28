"""Execution security boundaries per PRD Section 3.5.

Auto-Allowed:
  - Opening meeting URLs, reading calendar/inbox summaries, checking CeLOE LMS modules,
    creating Google Drive shortcuts.
Confirmation-Gated:
  - Sending external emails/chats, deleting/overwriting local files,
    system shutdown/restart, or arbitrary shell execution.
"""

from dataclasses import dataclass
from enum import Enum
import re


class SecurityDecision(str, Enum):
    AUTO_ALLOWED = "AUTO_ALLOWED"
    CONFIRMATION_GATED = "CONFIRMATION_GATED"


@dataclass(frozen=True)
class PolicyResult:
    decision: SecurityDecision
    reason: str


_GATED_PATTERNS = [
    (r"\b(hapus|delete|rm\b|remove|format|wipe|overwrite|timpa)\b", "Destructive file deletion or overwrite requires explicit confirmation."),
    (r"\b(shutdown|restart|reboot|matikan laptop|matikan pc|sleep pc)\b", "Power/system state changes require explicit confirmation."),
    (r"\b(kirim email|send email|kirim wa|send whatsapp|kirim pesan|reply sekarang)\b", "Sending external messages requires explicit confirmation."),
    (r"\b(jalankan command|run shell|powershell|cmd\.exe|exec\b|sudo)\b", "Arbitrary shell execution requires explicit confirmation."),
]


def evaluate_command_policy(utterance: str) -> PolicyResult:
    text = utterance.strip().lower()
    for pattern, reason in _GATED_PATTERNS:
        if re.search(pattern, text):
            return PolicyResult(decision=SecurityDecision.CONFIRMATION_GATED, reason=reason)
    return PolicyResult(
        decision=SecurityDecision.AUTO_ALLOWED,
        reason="Safe read/open/agent-research action permitted automatically.",
    )
