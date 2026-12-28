"""Entrypoint for the PiNiance Windows Laptop Agent daemon."""

import asyncio
import json
from pathlib import Path
import threading

from .config import load_config
from .hud_server import CornerHUDServer
from .router import CommandRouter
from .stt import LocalWhisperSTT


async def brain_ws_listener(cfg, router: CommandRouter, hud: CornerHUDServer) -> None:
    """Maintains a persistent WebSocket to PiNiance Brain so laptop_online stays accurate
    and incoming open_meeting_url events execute automatically."""
    try:
        import websockets  # type: ignore
    except ImportError:
        print("[Agent] 'websockets' not installed; skipping Brain WS auto-sync (pip install -r requirements.txt).")
        return

    while True:
        try:
            async with websockets.connect(cfg.brain_ws_url) as ws:
                print(f"[Agent] Connected to PiNiance Brain WS ({cfg.brain_base_url})")
                async for raw in ws:
                    event = json.loads(raw)
                    res = router.handle_brain_event(event)
                    if res:
                        print(f"[Agent/BrainEvent] {res.message}")
                        hud.publish(res.hud_phase, res.message, res.tool_trace, visible=True)
        except Exception as exc:
            print(f"[Agent] Brain WS disconnected ({exc}); reconnecting in 5s...")
            await asyncio.sleep(5)


def register_hotkey_listener(cfg, stt: LocalWhisperSTT, router: CommandRouter, hud: CornerHUDServer) -> None:
    """Registers fallback global hotkey (Ctrl+Shift+P) to trigger local faster-whisper capture."""
    try:
        import keyboard  # type: ignore
    except ImportError:
        print("[Agent] 'keyboard' package not installed; using CLI fallback input.")
        return

    def on_hotkey() -> None:
        hud.publish("LISTENING", 'Mendengarkan perintahmu ("Oy PiNiance")...', f"HOTKEY: {cfg.hotkey}", visible=True)
        try:
            text = stt.record_and_transcribe(seconds=5.0)
            if not text:
                hud.publish("STANDBY", "Nggak kedengeran suara, coba lagi ya.", "", visible=True)
                return
            res = router.route(text)
            print(f"[Voice -> {res.status}] {text} => {res.message}")
            hud.publish(res.hud_phase, res.message, res.tool_trace, visible=True)
        except Exception as exc:
            hud.publish("ERROR", f"Voice STT error: {exc}", "", visible=True)

    keyboard.add_hotkey(cfg.hotkey, on_hotkey)
    print(f"[Agent] Global hotkey armed: {cfg.hotkey}")


def main() -> None:
    cfg = load_config(".env")
    hud_dir = Path(__file__).resolve().parent.parent / "hud"
    hud = CornerHUDServer(cfg.hud_port, hud_dir)
    hud.start_background()
    print(f"[Agent] Auto-Hide Corner HUD serving at http://127.0.0.1:{cfg.hud_port}")

    router = CommandRouter(cfg)
    stt = LocalWhisperSTT(cfg)
    register_hotkey_listener(cfg, stt, router, hud)

    # Start Brain WS listener in background event loop
    ws_thread = threading.Thread(
        target=lambda: asyncio.run(brain_ws_listener(cfg, router, hud)),
        daemon=True,
    )
    ws_thread.start()

    print('[Agent] Interactive console ready. Type a simulated voice command (e.g., "Oy PiNiance, dah nyampe!") or "quit":')
    while True:
        try:
            line = input("Oy PiNiance > ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not line:
            continue
        if line.lower() in {"quit", "exit"}:
            break
        res = router.route(line)
        print(f"  [{res.hud_phase}] {res.message}")
        if res.tool_trace:
            print(f"  trace: {res.tool_trace}")
        hud.publish(res.hud_phase, res.message, res.tool_trace, visible=True)


if __name__ == "__main__":
    main()
