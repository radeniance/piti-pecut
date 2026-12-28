from dataclasses import dataclass
import os
from pathlib import Path


@dataclass(frozen=True)
class AgentConfig:
    brain_base_url: str
    brain_api_secret: str
    wake_phrase: str
    hotkey: str
    whisper_model: str
    whisper_device: str
    whisper_initial_prompt: str
    hud_port: int
    antigravity_ls_address: str
    antigravity_csrf_token: str

    @property
    def brain_ws_url(self) -> str:
        base = self.brain_base_url.rstrip("/")
        if base.startswith("https://"):
            ws_base = "wss://" + base[len("https://"):]
        elif base.startswith("http://"):
            ws_base = "ws://" + base[len("http://"):]
        else:
            ws_base = "ws://" + base
        return f"{ws_base}/ws?role=agent&secret={self.brain_api_secret}"


def _load_dotenv(path: Path) -> None:
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and not os.environ.get(k):
            os.environ[k] = v


def load_config(env_path: str = ".env") -> AgentConfig:
    _load_dotenv(Path(env_path))
    return AgentConfig(
        brain_base_url=os.environ.get("BRAIN_BASE_URL", "http://localhost:8090").rstrip("/"),
        brain_api_secret=os.environ.get("BRAIN_API_SECRET", "dev-local-secret"),
        wake_phrase=os.environ.get("WAKE_PHRASE", "oy piniance").lower(),
        hotkey=os.environ.get("HOTKEY", "ctrl+shift+p"),
        whisper_model=os.environ.get("WHISPER_MODEL", "small"),
        whisper_device=os.environ.get("WHISPER_DEVICE", "auto"),
        whisper_initial_prompt=os.environ.get(
            "WHISPER_INITIAL_PROMPT",
            "PiNiance, Piti, Radeniance, Telkom University, CeLOE LMS, S4H00, SAP, Vercel, Google Meet",
        ),
        hud_port=int(os.environ.get("HUD_PORT", "8765")),
        antigravity_ls_address=os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip(),
        antigravity_csrf_token=os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "").strip(),
    )
