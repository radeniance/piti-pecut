import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

interface RadenianceRigAPI {
  draw: (ctx: CanvasRenderingContext2D, opts: Record<string, unknown>) => void;
}

declare global {
  interface Window {
    RadenianceRig?: RadenianceRigAPI;
    __TAURI_INTERNALS__?: unknown;
  }
}

type Corner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
type MicMode = 'hold' | 'handsfree';
type OverlayPhase = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING' | 'CONFIRM_GATE';

interface PendingConfirm {
  callId: string;
  task: string;
}

const CORNER_CLASSES: Record<Corner, string> = {
  'bottom-right': 'bottom-14 right-5',
  'bottom-left': 'bottom-14 left-5',
  'top-right': 'top-5 right-5',
  'top-left': 'top-5 left-5',
};

const isTauri = () => Boolean(window.__TAURI_INTERNALS__);

export function OverlayApp() {
  const [corner, setCorner] = useState<Corner>(
    () => (localStorage.getItem('piniance_corner') as Corner) || 'bottom-right',
  );
  const [interactive, setInteractive] = useState(false);
  const [visible, setVisible] = useState(false);
  const [micMode, setMicMode] = useState<MicMode>('hold');
  const [isHolding, setIsHolding] = useState(false);
  const [sessionState, setSessionState] = useState<'OFF' | 'CONNECTING' | 'LIVE'>('OFF');
  const [speaking, setSpeaking] = useState(false);
  const [phase, setPhase] = useState<OverlayPhase>('IDLE');
  const [caption, setCaption] = useState('Tahan Ctrl+Shift+Space untuk ngobrol dengan PiNiance.');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const [brainUrl] = useState(
    () => localStorage.getItem('piniance_api_base') || 'http://localhost:8090',
  );
  const [apiSecret] = useState(
    () => localStorage.getItem('piniance_api_secret') || 'dev-local-secret',
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const hideTimerRef = useRef<number>(0);

  const phaseRef = useRef<OverlayPhase>(phase);
  const speakingRef = useRef<boolean>(speaking);
  phaseRef.current = phase;
  speakingRef.current = speaking;

  const hideFully = useCallback(async () => {
    setVisible(false);
    setInteractive(false);
    if (isTauri()) {
      await invoke('hide_overlay').catch(() => undefined);
    }
  }, []);

  const scheduleAutoHide = useCallback(() => {
    window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (phaseRef.current === 'IDLE' && !speakingRef.current) {
        void hideFully();
      }
    }, 5000);
  }, [hideFully]);

  const wakeOverlay = useCallback(
    (nextPhase: OverlayPhase, nextCaption: string, keepInteractive = false) => {
      window.clearTimeout(hideTimerRef.current);
      setVisible(true);
      setPhase(nextPhase);
      setCaption(nextCaption);
      setInteractive(keepInteractive);
      if (isTauri()) {
        void invoke('show_overlay', { clickThrough: !keepInteractive }).catch(() => undefined);
      }
    },
    [],
  );

  const setMicEnabled = useCallback((enabled: boolean) => {
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }, []);

  // Open a single persistent audio-only gemini-live-1 WebRTC session (auto-suspends when muted, 0 fake heartbeats)
  const ensureLiveSession = useCallback(
    async (startUnmuted: boolean) => {
      if (sessionState === 'LIVE' || sessionState === 'CONNECTING') {
        setMicEnabled(startUnmuted);
        return;
      }
      setSessionState('CONNECTING');
      wakeOverlay('THINKING', 'Menyambungkan sesi Live PiNiance...');

      try {
        const res = await fetch(`${brainUrl}/api/live/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-PiNiance-Secret': apiSecret,
          },
          body: JSON.stringify({ mode: 'desktop_tauri_overlay' }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
          throw new Error(err.error || `HTTP ${res.status}`);
        }
        const creds = (await res.json()) as { interaction_id: string; auth_token: string };

        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        mediaStream.getAudioTracks().forEach((t) => {
          t.enabled = startUnmuted;
        });
        streamRef.current = mediaStream;

        const pc = new RTCPeerConnection();
        pcRef.current = pc;
        mediaStream.getTracks().forEach((track) => pc.addTrack(track, mediaStream));

        pc.ontrack = (ev) => {
          if (audioRef.current && ev.streams[0]) {
            audioRef.current.srcObject = ev.streams[0];
            void audioRef.current.play().catch(() => undefined);
          }
        };

        const dc = pc.createDataChannel('events');
        dcRef.current = dc;
        dc.onmessage = async (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            const et = String(msg.event_type || '');
            if (et === 'output.audio.start') {
              setSpeaking(true);
              wakeOverlay('SPEAKING', 'PiNiance sedang berbicara...');
            }
            if (et === 'output.audio.stop' || et === 'output.interrupted') {
              setSpeaking(false);
              setPhase('IDLE');
              scheduleAutoHide();
            }
            if (et === 'output.transcript.stop' && msg.source === 'model' && typeof msg.text === 'string') {
              setCaption(msg.text);
            }
            if (et === 'function_call') {
              const name = String(msg.name || '');
              const callId = String(msg.call_id || '');
              const args = (msg.arguments as Record<string, unknown>) || {};
              let toolResult: Record<string, unknown> = { ok: true };

              if (name === 'delegate_to_antigravity') {
                const task = String(args.task || '');
                wakeOverlay('THINKING', `Meneruskan ke Antigravity: ${task}`);
                if (isTauri()) {
                  const resObj = await invoke<{ status: string; message: string }>('dispatch_antigravity', {
                    task,
                    confirmed: false,
                  });
                  if (resObj.status === 'confirmation_required') {
                    setPendingConfirm({ callId, task });
                    wakeOverlay('CONFIRM_GATE', resObj.message, true);
                  }
                  toolResult = resObj;
                } else {
                  toolResult = { status: 'delegated', task };
                }
              } else {
                const apiRes = await fetch(`${brainUrl}/api/live/tool-call`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-PiNiance-Secret': apiSecret,
                  },
                  body: JSON.stringify({ name, args }),
                });
                toolResult = (await apiRes.json().catch(() => ({ ok: apiRes.ok }))) as Record<string, unknown>;
              }

              dc.send(
                JSON.stringify({
                  event_type: 'function_result',
                  call_id: callId,
                  name,
                  is_error: false,
                  result: toolResult,
                }),
              );
            }
          } catch {
            // Ignore malformed events
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        const sdpRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(creds.interaction_id)}:webrtc`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': creds.auth_token,
            },
            body: JSON.stringify({ offer_sdp: offer.sdp }),
          },
        );
        if (!sdpRes.ok) {
          throw new Error(`WebRTC SDP failed (${sdpRes.status})`);
        }
        const { answer_sdp } = (await sdpRes.json()) as { answer_sdp: string };
        await pc.setRemoteDescription({ type: 'answer', sdp: answer_sdp });

        setSessionState('LIVE');
        if (startUnmuted) {
          wakeOverlay('LISTENING', 'Mendengarkan... (lepas tombol untuk kirim)');
        }
      } catch (err) {
        setSessionState('OFF');
        wakeOverlay('IDLE', `Live Voice belum siap: ${err instanceof Error ? err.message : String(err)}`);
        scheduleAutoHide();
      }
    },
    [apiSecret, brainUrl, scheduleAutoHide, sessionState, setMicEnabled, wakeOverlay],
  );

  // Sync WebSocket with PiNiance Brain (?role=agent) so laptop_online lights up & Meet URLs auto-open
  useEffect(() => {
    const wsBase = brainUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
    const url = `${wsBase}/ws?role=agent&secret=${encodeURIComponent(apiSecret)}`;
    let ws: WebSocket | null = null;
    let closed = false;
    let retryTimer = 0;

    const connect = () => {
      try {
        ws = new WebSocket(url);
        ws.onmessage = async (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type?: string; payload?: Record<string, unknown> };
          if (msg.type === 'open_meeting_url' && msg.payload?.meeting_url) {
            const meetUrl = String(msg.payload.meeting_url);
            wakeOverlay('SPEAKING', `Welcome back! Membuka link Meet...`);
            if (isTauri()) {
              await invoke('open_meeting_url', { url: meetUrl }).catch(() => undefined);
            } else {
              window.open(meetUrl, '_blank', 'noopener');
            }
            scheduleAutoHide();
          }
          if (msg.type === 'delegate_antigravity' && msg.payload?.task) {
            const task = String(msg.payload.task);
            const confirmed = Boolean(msg.payload.confirmed);
            wakeOverlay('THINKING', `Menjalankan via Antigravity: ${task}`);
            if (isTauri()) {
              await invoke('dispatch_antigravity', { task, confirmed }).catch(() => undefined);
            }
            scheduleAutoHide();
          }
        };
        ws.onclose = () => {
          if (!closed) retryTimer = window.setTimeout(connect, 4000);
        };
      } catch {
        if (!closed) retryTimer = window.setTimeout(connect, 4000);
      }
    };
    connect();

    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [apiSecret, brainUrl, scheduleAutoHide, wakeOverlay]);

  // Listen to native Tauri events (Global Hold-to-Talk shortcut & Tray menu actions)
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenHotkey: (() => void) | undefined;
    let unlistenTray: (() => void) | undefined;

    void listen<{ state: string }>('piniance-hotkey', (ev) => {
      if (ev.payload.state === 'pressed') {
        setIsHolding(true);
        wakeOverlay('LISTENING', 'Mendengarkan... (lepas Ctrl+Shift+Space untuk kirim)');
        void ensureLiveSession(true);
      } else if (ev.payload.state === 'released') {
        setIsHolding(false);
        if (micMode === 'hold') {
          setMicEnabled(false);
          setPhase('THINKING');
          setCaption('Memproses suaramu...');
        }
      }
    }).then((fn) => {
      unlistenHotkey = fn;
    });

    void listen<{ action: string }>('piniance-tray', (ev) => {
      if (ev.payload.action === 'preview_overlay') {
        wakeOverlay('LISTENING', 'Preview aktif (Click-Through). Tahan Ctrl+Shift+Space untuk ngobrol!', false);
        scheduleAutoHide();
      } else if (ev.payload.action === 'toggle_interactive') {
        wakeOverlay('IDLE', 'Mode Interaktif: Alt+Click untuk pindah pojok, atau klik Sembunyikan.', true);
      } else if (ev.payload.action === 'hide_overlay') {
        void hideFully();
      } else if (ev.payload.action === 'toggle_mode') {
        setMicMode((prev) => {
          const next = prev === 'hold' ? 'handsfree' : 'hold';
          if (sessionState === 'LIVE') {
            setMicEnabled(next === 'handsfree');
          }
          wakeOverlay(next === 'handsfree' ? 'LISTENING' : 'IDLE', `Mode diubah ke ${next === 'handsfree' ? 'Hands-Free Live' : 'Hold-to-Talk'}`);
          scheduleAutoHide();
          return next;
        });
      }
    }).then((fn) => {
      unlistenTray = fn;
    });

    return () => {
      unlistenHotkey?.();
      unlistenTray?.();
    };
  }, [ensureLiveSession, hideFully, micMode, scheduleAutoHide, sessionState, setMicEnabled, wakeOverlay]);

  // Render live 60 FPS RadenianceRig bust inside the corner companion card
  useEffect(() => {
    let rafId = 0;
    const render = (ms: number) => {
      const canvas = canvasRef.current;
      if (canvas && window.RadenianceRig) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const p = phaseRef.current;
          const talking = speakingRef.current || p === 'SPEAKING';
          let expression = 'neutral';
          let pose = 'idle';
          let fx = 'none';
          if (p === 'LISTENING') {
            expression = 'happy';
            pose = 'wave';
          } else if (p === 'THINKING') {
            expression = 'thinking';
            pose = 'chinThink';
            fx = 'question';
          } else if (p === 'SPEAKING') {
            expression = 'happy';
            pose = 'present';
            fx = 'sparkle';
          } else if (p === 'CONFIRM_GATE') {
            expression = 'surprised';
            pose = 'pointUp';
            fx = 'exclaim';
          }
          window.RadenianceRig.draw(ctx, {
            x: canvas.width / 2,
            y: canvas.height - 2,
            scale: 0.56,
            t: ms / 1000,
            framing: 'bust',
            expression,
            pose,
            motion: talking ? 'talk' : 'idle',
            blink: 'auto',
            speaking: talking,
            fx,
            shadow: false,
          });
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  // Snap-to-Corner repositioning strictly on Alt + Click
  const handleAltSnap = (e: React.MouseEvent) => {
    if (!e.altKey) return;
    const order: Corner[] = ['bottom-right', 'bottom-left', 'top-left', 'top-right'];
    const next = order[(order.indexOf(corner) + 1) % order.length];
    setCorner(next);
    localStorage.setItem('piniance_corner', next);
  };

  const handleConfirmDecision = async (approve: boolean) => {
    const task = pendingConfirm?.task;
    setPendingConfirm(null);
    if (approve && task && isTauri()) {
      await invoke('dispatch_antigravity', { task, confirmed: true }).catch(() => undefined);
      setCaption(`Dikonfirmasi & dikirim ke Antigravity: ${task}`);
    } else {
      setCaption('Aksi sensitif dibatalkan.');
    }
    setPhase('IDLE');
    void hideFully();
  };

  const auraActive = phase === 'LISTENING' || phase === 'SPEAKING' || isHolding;

  return (
    <div className="w-screen h-screen relative overflow-hidden bg-transparent">
      {/* Full-Screen Click-Through Sakura Pink -> Sky Cyan Ambient Border Aura */}
      <div className={`ambient-edge-aura ${auraActive ? 'active' : 'idle'}`} />

      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {/* Docked Snap-to-Corner Companion Card */}
      <div
        onClick={handleAltSnap}
        title="Alt+Click untuk pindah pojok (Snap-to-Corner)"
        className={`fixed z-20 ${CORNER_CLASSES[corner]} w-[340px] rounded-3xl border border-white/15 bg-[#12161b]/92 backdrop-blur-md text-[#f2f4f7] p-3.5 shadow-2xl transition-all duration-300 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-3">
          <div className="w-20 h-20 rounded-2xl bg-[#1b2129] border border-white/10 shrink-0 overflow-hidden flex items-center justify-center">
            <canvas ref={canvasRef} width={96} height={96} className="w-20 h-20 block" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[#ee6b98]">
                {phase === 'IDLE' ? 'PiNiance' : phase.replace('_', ' ')}
              </span>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/10 text-[#3eb4d4]">
                {micMode === 'hold' ? 'Hold-to-Talk' : 'Hands-Free'}
              </span>
            </div>
            <p className="text-xs text-[#e5e9f0] leading-snug line-clamp-3">{caption}</p>
          </div>
        </div>

        {pendingConfirm && (
          <div className="mt-3 pt-2.5 border-t border-white/10 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleConfirmDecision(true)}
              className="flex-1 py-1.5 rounded-full text-xs font-medium bg-[#ee6b98] text-white cursor-pointer"
            >
              Ya, Jalankan
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmDecision(false)}
              className="flex-1 py-1.5 rounded-full text-xs font-medium bg-white/10 text-white/80 cursor-pointer"
            >
              Batal
            </button>
          </div>
        )}

        {interactive && !pendingConfirm && (
          <div className="mt-3 pt-2.5 border-t border-white/10 flex items-center justify-between gap-2 text-[11px]">
            <button
              type="button"
              onClick={() => {
                const next = micMode === 'hold' ? 'handsfree' : 'hold';
                setMicMode(next);
                void ensureLiveSession(next === 'handsfree');
              }}
              className="px-3 py-1 rounded-full bg-white/10 hover:bg-white/15 cursor-pointer"
            >
              {micMode === 'hold' ? 'Switch Hands-Free' : 'Switch Hold'}
            </button>
            <button
              type="button"
              onClick={() => void hideFully()}
              className="px-3 py-1 rounded-full text-white/60 hover:text-white cursor-pointer"
            >
              Sembunyikan
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
