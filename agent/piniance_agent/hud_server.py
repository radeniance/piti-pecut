"""Zero-dependency local HTTP + SSE server for the Auto-Hide RadenianceRig Corner HUD."""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import queue
import threading
from typing import List


class CornerHUDServer:
    def __init__(self, port: int, hud_dir: Path) -> None:
        self.port = port
        self.hud_dir = hud_dir
        self._listeners: List[queue.Queue[str]] = []
        self._lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None

    def publish(self, phase: str, message: str, tool_trace: str = "", visible: bool = True) -> None:
        payload = json.dumps({
            "visible": visible,
            "phase": phase,
            "message": message,
            "tool_trace": tool_trace,
        })
        with self._lock:
            dead = []
            for q in self._listeners:
                try:
                    q.put_nowait(payload)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self._listeners.remove(q)

    def start_background(self) -> None:
        parent = self
        hud_root = str(self.hud_dir)

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=hud_root, **kwargs)

            def log_message(self, format, *args):
                return

            def do_GET(self):
                if self.path == "/events":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()
                    q: queue.Queue[str] = queue.Queue(maxsize=32)
                    with parent._lock:
                        parent._listeners.append(q)
                    try:
                        while True:
                            data = q.get()
                            self.wfile.write(f"data: {data}\n\n".encode("utf-8"))
                            self.wfile.flush()
                    except Exception:
                        pass
                    finally:
                        with parent._lock:
                            if q in parent._listeners:
                                parent._listeners.remove(q)
                    return
                super().do_GET()

        self._server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        t = threading.Thread(target=self._server.serve_forever, daemon=True)
        t.start()
