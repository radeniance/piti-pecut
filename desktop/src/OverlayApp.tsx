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

interface ExprOverride {
  expression?: string;
  pose?: string;
  fx?: string;
}

interface PendingConfirm {
  kind: 'antigravity' | 'power';
  label: string;
  payload: string;
}

const CORNER_CLASSES: Record<Corner, string> = {
  'bottom-right': 'bottom-14 right-5',
  'bottom-left': 'bottom-14 left-5',
  'top-right': 'top-5 right-5',
  'top-left': 'top-5 left-5',
};

const isTauri = () => Boolean(window.__TAURI_INTERNALS__);

const utf8Decoder = new TextDecoder('utf-8');

async function decodeDataChannelPayload(rawData: unknown): Promise<string | null> {
  if (typeof rawData === 'string') return rawData;
  if (rawData instanceof ArrayBuffer) return utf8Decoder.decode(new Uint8Array(rawData));
  if (ArrayBuffer.isView(rawData)) return utf8Decoder.decode(rawData);
  if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
    return await rawData.text();
  }
  return null;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 1200): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

let audioCtx: AudioContext | null = null;
function playChime(freqs: number[], dur = 0.13) {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = audioCtx || new Ctor();
    const now = audioCtx.currentTime;
    freqs.forEach((f, idx) => {
      if (!audioCtx) return;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      const t0 = now + idx * 0.085;
      osc.frequency.setValueAtTime(f, t0);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.11, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    });
  } catch {
    // Ignore audio errors
  }
}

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
  const [caption, setCaption] = useState('Tahan Alt Kanan (atau Ctrl+Shift+Space) untuk ngobrol, Bos.');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [exprOverride, setExprOverride] = useState<ExprOverride | null>(null);

  const [brainUrl, setBrainUrl] = useState(
    () => localStorage.getItem('piniance_api_base') || 'http://localhost:8090',
  );
  const [apiSecret, setApiSecret] = useState(
    () => localStorage.getItem('piniance_api_secret') || 'dev-local-secret',
  );
  const [secretInput, setSecretInput] = useState(
    () => localStorage.getItem('piniance_api_secret') || 'dev-local-secret',
  );
  const [configReady, setConfigReady] = useState(() => !isTauri());

  useEffect(() => {
    if (!isTauri()) return;
    void invoke<{ brain_url?: string | null; api_secret?: string | null }>('get_runtime_config')
      .then((cfg) => {
        if (cfg.brain_url) {
          setBrainUrl(cfg.brain_url);
        }
        if (cfg.api_secret) {
          setApiSecret(cfg.api_secret);
          setSecretInput(cfg.api_secret);
        }
      })
      .catch(() => undefined)
      .finally(() => setConfigReady(true));
  }, []);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const hideTimerRef = useRef<number>(0);

  const phaseRef = useRef<OverlayPhase>(phase);
  const speakingRef = useRef<boolean>(speaking);
  const holdingRef = useRef<boolean>(isHolding);
  const pendingConfirmRef = useRef<PendingConfirm | null>(pendingConfirm);
  const exprRef = useRef<ExprOverride | null>(exprOverride);
  const desiredMicRef = useRef<boolean>(false);
  const sessionStateRef = useRef<'OFF' | 'CONNECTING' | 'LIVE'>(sessionState);
  const transcriptsRef = useRef<Map<string, { source: string; text: string }>>(new Map());
  phaseRef.current = phase;
  speakingRef.current = speaking;
  holdingRef.current = isHolding;
  pendingConfirmRef.current = pendingConfirm;
  exprRef.current = exprOverride;
  sessionStateRef.current = sessionState;

  const hideFully = useCallback(async () => {
    setVisible(false);
    setInteractive(false);
    setExprOverride(null);
    setPhase('IDLE');
    if (isTauri()) {
      await invoke('hide_overlay').catch(() => undefined);
    }
  }, []);

  const scheduleAutoHide = useCallback(
    (delayMs = 5000, forceIdle = false) => {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(() => {
        if (holdingRef.current || speakingRef.current) return;
        if (forceIdle && phaseRef.current !== 'CONFIRM_GATE') {
          setPhase('IDLE');
          void hideFully();
        } else if (phaseRef.current === 'IDLE') {
          void hideFully();
        }
      }, delayMs);
    },
    [hideFully],
  );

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
    desiredMicRef.current = enabled;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }, []);

  const ensureLiveSession = useCallback(
    async (startUnmuted: boolean) => {
      desiredMicRef.current = startUnmuted;
      if (sessionStateRef.current === 'LIVE' || sessionStateRef.current === 'CONNECTING') {
        setMicEnabled(startUnmuted);
        return;
      }
      sessionStateRef.current = 'CONNECTING';
      setSessionState('CONNECTING');
      wakeOverlay('THINKING', 'Menyambungkan sesi Live PiNiance...');

      try {
        let creds: { interaction_id: string; auth_token: string };
        if (isTauri()) {
          creds = await invoke<{ interaction_id: string; auth_token: string }>('create_live_session', {
            brainUrl,
            apiSecret,
          });
        } else {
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
          creds = (await res.json()) as { interaction_id: string; auth_token: string };
        }

        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        mediaStream.getAudioTracks().forEach((t) => {
          t.enabled = desiredMicRef.current;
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

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
            sessionStateRef.current = 'OFF';
            setSessionState('OFF');
            setSpeaking(false);
          }
        };

        const handleDataEvent = async (dc: RTCDataChannel, rawData: unknown) => {
          try {
            const decoded = await decodeDataChannelPayload(rawData);
            if (!decoded) return;
            const msg = JSON.parse(decoded) as Record<string, unknown>;
            const et = String(msg.event_type || '');
            if (et === 'output.audio.start') {
              setSpeaking(true);
              playChime([523.25, 659.25], 0.11);
              wakeOverlay('SPEAKING', 'PiNiance berbicara...');
            }
            if (et === 'output.audio.stop') {
              setSpeaking(false);
            }
            if (et === 'output.interrupted') {
              setSpeaking(false);
              if (phaseRef.current !== 'CONFIRM_GATE') {
                setPhase('IDLE');
                scheduleAutoHide();
              }
            }
            if (et === 'interaction.status_update') {
              const st = String(msg.status || '');
              if (st === 'idle') {
                setSpeaking(false);
                if (phaseRef.current !== 'CONFIRM_GATE') {
                  setPhase('IDLE');
                  scheduleAutoHide();
                }
              } else if (st === 'failed' || st === 'cancelled') {
                setSpeaking(false);
                wakeOverlay('IDLE', `Sesi Live: ${st}`);
                scheduleAutoHide();
              }
            }
            if (et === 'error') {
              const errObj = (msg.error as Record<string, unknown>) || {};
              wakeOverlay('IDLE', `Gemini error: ${String(errObj.message || errObj.code || 'unknown')}`);
              scheduleAutoHide();
            }
            if (et === 'output.transcript.start') {
              const tid = String(msg.transcript_id || '');
              const source = String(msg.source || 'model');
              if (tid) transcriptsRef.current.set(tid, { source, text: '' });
            }
            if (et === 'output.transcript.delta') {
              const tid = String(msg.transcript_id || '');
              const chunk = typeof msg.text === 'string' ? msg.text : '';
              if (tid && chunk) {
                const cur = transcriptsRef.current.get(tid) || { source: 'model', text: '' };
                cur.text += chunk;
                transcriptsRef.current.set(tid, cur);
                if (cur.source === 'model') {
                  setCaption(cur.text.trim());
                }
              }
            }
            if (et === 'output.transcript.stop') {
              const tid = String(msg.transcript_id || '');
              const entry = tid ? transcriptsRef.current.get(tid) : undefined;
              if (entry && entry.source === 'model' && entry.text.trim()) {
                setCaption(entry.text.trim());
              }
              if (tid) transcriptsRef.current.delete(tid);
            }
            if (et === 'function_call') {
              const name = String(msg.name || '');
              const callId = String(msg.call_id || '');
              const args = (msg.arguments as Record<string, unknown>) || {};
              let toolResult: Record<string, unknown> = { ok: true };

              if (name === 'set_avatar_expression') {
                const expr = typeof args.expression === 'string' ? args.expression : 'neutral';
                const pose = typeof args.pose === 'string' ? args.pose : undefined;
                const fx = typeof args.fx === 'string' ? args.fx : 'none';
                setExprOverride({ expression: expr, pose, fx });
                toolResult = { ok: true, expression: expr };
              } else if (name === 'open_app') {
                const apps = Array.isArray(args.apps) ? args.apps.map(String) : [];
                wakeOverlay('SPEAKING', `Membuka ${apps.join(', ')}, Bos!`);
                if (isTauri()) {
                  const launched = await invoke<string[]>('open_app', { apps }).catch((e) => {
                    toolResult = { ok: false, error: String(e) };
                    return [];
                  });
                  if (launched.length) toolResult = { ok: true, launched };
                }
              } else if (name === 'close_app') {
                const apps = Array.isArray(args.apps) ? args.apps.map(String) : [];
                wakeOverlay('SPEAKING', `Menutup ${apps.join(', ')}, Bos!`);
                if (isTauri()) {
                  const closedApps = await invoke<string[]>('close_app', { apps }).catch((e) => {
                    toolResult = { ok: false, error: String(e) };
                    return [];
                  });
                  if (closedApps.length) toolResult = { ok: true, closed: closedApps };
                }
              } else if (name === 'get_active_window') {
                if (isTauri()) {
                  toolResult = await invoke<Record<string, unknown>>('get_active_window').catch((e) => ({
                    ok: false,
                    error: String(e),
                  }));
                }
              } else if (name === 'browser_pilot') {
                const action = String(args.action || '');
                const query = typeof args.query === 'string' ? args.query : undefined;
                const url = typeof args.url === 'string' ? args.url : undefined;
                setExprOverride({ expression: 'wink', pose: 'present', fx: 'sparkle' });
                wakeOverlay('THINKING', `Browser Pilot: ${query || url || action}...`);
                if (isTauri()) {
                  toolResult = await invoke<Record<string, unknown>>('browser_pilot', {
                    action,
                    query,
                    url,
                  }).catch((e) => ({ ok: false, message: String(e) }));
                  if (typeof toolResult.message === 'string') {
                    setCaption(toolResult.message);
                  }
                }
              } else if (name === 'confirm_pending_action') {
                const approve = Boolean(args.approve);
                const req = pendingConfirmRef.current;
                if (!req) {
                  toolResult = { ok: false, message: 'Tidak ada aksi sensitif yang sedang menunggu konfirmasi.' };
                } else {
                  setPendingConfirm(null);
                  if (approve && isTauri()) {
                    if (req.kind === 'power') {
                      toolResult = await invoke<Record<string, unknown>>('power_action', {
                        action: req.payload,
                        confirmed: true,
                      }).catch((e) => ({ ok: false, error: String(e) }));
                    } else {
                      toolResult = await invoke<Record<string, unknown>>('dispatch_antigravity', {
                        task: req.payload,
                        confirmed: true,
                        brainUrl,
                        apiSecret,
                      }).catch((e) => ({ ok: false, error: String(e) }));
                    }
                    wakeOverlay('THINKING', `Dikonfirmasi via suara: ${req.payload}`);
                  } else {
                    toolResult = { ok: true, status: 'cancelled', message: 'Aksi dibatalkan oleh Bos.' };
                    wakeOverlay('IDLE', 'Aksi sensitif dibatalkan, Bos.');
                  }
                  scheduleAutoHide(4500, true);
                }
              } else if (name === 'open_url') {
                const url = String(args.url || '').trim();
                wakeOverlay('SPEAKING', `Membuka ${url}...`);
                if (isTauri()) {
                  await invoke('open_url', { url }).catch((e) => {
                    toolResult = { ok: false, error: String(e) };
                    wakeOverlay('IDLE', `URL ditolak: ${String(e)}`);
                  });
                  if (toolResult.ok !== false) {
                    toolResult = { ok: true, opened_url: url };
                  }
                }
              } else if (name === 'media_control') {
                const action = String(args.action || '');
                wakeOverlay('SPEAKING', `Kontrol media: ${action}`);
                if (isTauri()) {
                  await invoke('media_control', { action }).catch((e) => {
                    toolResult = { ok: false, error: String(e) };
                  });
                }
              } else if (name === 'power_action') {
                const action = String(args.action || '');
                if (isTauri()) {
                  const resObj = await invoke<{ status: string; message: string }>('power_action', {
                    action,
                    confirmed: false,
                  });
                  if (resObj.status === 'confirmation_required') {
                    setPendingConfirm({ kind: 'power', label: resObj.message, payload: action });
                    wakeOverlay('CONFIRM_GATE', resObj.message, true);
                  }
                  toolResult = resObj;
                }
              } else if (name === 'delegate_to_antigravity') {
                const task = String(args.task || '');
                if (isTauri()) {
                  const resObj = await invoke<{ status: string; message: string }>('dispatch_antigravity', {
                    task,
                    confirmed: false,
                    brainUrl,
                    apiSecret,
                  });
                  if (resObj.status === 'confirmation_required') {
                    setPendingConfirm({ kind: 'antigravity', label: resObj.message, payload: task });
                    wakeOverlay('CONFIRM_GATE', resObj.message, true);
                  } else if (resObj.status === 'queued_local') {
                    wakeOverlay('IDLE', resObj.message);
                    scheduleAutoHide();
                  } else {
                    setExprOverride({ expression: 'thinking', pose: 'chinThink', fx: 'idea' });
                    wakeOverlay('THINKING', `Antigravity sedang kerja: ${task}`);
                    scheduleAutoHide();
                  }
                  toolResult = resObj;
                }
              } else {
                if (isTauri()) {
                  toolResult = await invoke<Record<string, unknown>>('call_brain_tool', {
                    brainUrl,
                    apiSecret,
                    name,
                    args,
                  }).catch((e) => ({ ok: false, error: String(e) }));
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
              }

              const activeDc = dc.readyState === 'open' ? dc : dcRef.current;
              if (activeDc && activeDc.readyState === 'open') {
                activeDc.send(
                  JSON.stringify({
                    event_type: 'function_result',
                    call_id: callId,
                    name,
                    is_error: toolResult.ok === false,
                    result: toolResult,
                  }),
                );
              }
            }
          } catch {
            // Ignore malformed frames
          }
        };

        const dc = pc.createDataChannel('events');
        dc.binaryType = 'arraybuffer';
        dcRef.current = dc;
        dc.onmessage = (ev) => void handleDataEvent(dc, ev.data);
        pc.ondatachannel = (ev) => {
          ev.channel.binaryType = 'arraybuffer';
          dcRef.current = ev.channel;
          ev.channel.onmessage = (msgEv) => void handleDataEvent(ev.channel, msgEv.data);
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc, 1200);
        const offerSdp = pc.localDescription?.sdp || offer.sdp || '';

        let answerSdp: string;
        if (isTauri()) {
          answerSdp = await invoke<string>('exchange_webrtc_sdp', {
            interactionId: creds.interaction_id,
            authToken: creds.auth_token,
            offerSdp,
          });
        } else {
          const sdpRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(creds.interaction_id)}:webrtc`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': creds.auth_token,
              },
              body: JSON.stringify({ offer_sdp: offerSdp }),
            },
          );
          if (!sdpRes.ok) {
            throw new Error(`WebRTC SDP failed (${sdpRes.status})`);
          }
          const parsed = (await sdpRes.json()) as { answer_sdp: string };
          answerSdp = parsed.answer_sdp;
        }
        await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

        sessionStateRef.current = 'LIVE';
        setSessionState('LIVE');
        if (desiredMicRef.current) {
          wakeOverlay('LISTENING', 'Mendengarkan, Bos... (lepas tombol untuk kirim)');
        }
      } catch (err) {
        sessionStateRef.current = 'OFF';
        setSessionState('OFF');
        wakeOverlay('IDLE', `Live Voice belum siap: ${err instanceof Error ? err.message : String(err)}`);
        scheduleAutoHide();
      }
    },
    [apiSecret, brainUrl, scheduleAutoHide, setMicEnabled, wakeOverlay],
  );

  // Persistent WebSocket to PiNiance Brain: executes commands spoken from Phone PWA directly on this laptop!
  useEffect(() => {
    if (!configReady) return;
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
          const p = msg.payload || {};

          if (msg.type === 'open_meeting_url' && p.meeting_url) {
            playChime([523.25, 659.25], 0.14);
            wakeOverlay('SPEAKING', 'Welcome back Bos! Membuka link Meet...');
            if (isTauri()) await invoke('open_url', { url: String(p.meeting_url) }).catch(() => undefined);
            scheduleAutoHide(4500, true);
          } else if (msg.type === 'laptop_open_app' && Array.isArray(p.apps)) {
            const apps = p.apps.map(String);
            playChime([523.25, 659.25], 0.12);
            setExprOverride({ expression: 'wink', pose: 'okSign', fx: 'ok' });
            wakeOverlay('SPEAKING', `Membuka ${apps.join(', ')} di laptop, Bos!`);
            if (isTauri()) await invoke('open_app', { apps }).catch(() => undefined);
            scheduleAutoHide(4500, true);
          } else if (msg.type === 'laptop_close_app' && Array.isArray(p.apps)) {
            const apps = p.apps.map(String);
            playChime([440, 349.23], 0.12);
            setExprOverride({ expression: 'wink', pose: 'okSign', fx: 'ok' });
            wakeOverlay('SPEAKING', `Menutup ${apps.join(', ')} di laptop, Bos!`);
            if (isTauri()) await invoke('close_app', { apps }).catch(() => undefined);
            scheduleAutoHide(4500, true);
          } else if (msg.type === 'laptop_open_url' && p.url) {
            playChime([523.25, 659.25], 0.12);
            wakeOverlay('SPEAKING', `Membuka link di browser laptop...`);
            if (isTauri()) await invoke('open_url', { url: String(p.url) }).catch(() => undefined);
            scheduleAutoHide(4500, true);
          } else if (msg.type === 'laptop_browser_pilot' && p.action) {
            playChime([523.25, 659.25], 0.12);
            setExprOverride({ expression: 'wink', pose: 'present', fx: 'sparkle' });
            wakeOverlay('THINKING', `Browser Pilot: ${String(p.query || p.url || p.action)}...`);
            if (isTauri()) {
              const pilotRes = await invoke<{ ok?: boolean; message?: string }>('browser_pilot', {
                action: String(p.action),
                query: typeof p.query === 'string' ? p.query : undefined,
                url: typeof p.url === 'string' ? p.url : undefined,
              }).catch((e) => ({ ok: false, message: String(e) }));
              if (pilotRes?.message) setCaption(pilotRes.message);
            }
            scheduleAutoHide(5000, true);
          } else if (msg.type === 'laptop_media_control' && p.action) {
            wakeOverlay('SPEAKING', `Media: ${String(p.action)}`);
            if (isTauri()) await invoke('media_control', { action: String(p.action) }).catch(() => undefined);
            scheduleAutoHide(3500, true);
          } else if (msg.type === 'laptop_power_action' && p.action && p.confirmed) {
            wakeOverlay('SPEAKING', `Menjalankan ${String(p.action)} laptop, Bos...`);
            if (isTauri()) await invoke('power_action', { action: String(p.action), confirmed: true }).catch(() => undefined);
          } else if (msg.type === 'delegate_antigravity' && p.task) {
            setExprOverride({ expression: 'thinking', pose: 'chinThink', fx: 'idea' });
            wakeOverlay('THINKING', `Antigravity sedang kerja: ${String(p.task)}`);
            if (isTauri()) {
              await invoke('dispatch_antigravity', {
                task: String(p.task),
                confirmed: Boolean(p.confirmed),
                brainUrl,
                apiSecret,
              }).catch(() => undefined);
            }
            scheduleAutoHide(4500, true);
          } else if (msg.type === 'item_updated' && (p.status === 'NOTIFYING' || p.status === 'ESCALATED_CALL')) {
            playChime([587.33, 880, 1174.66], 0.16);
            setExprOverride({ expression: 'annoyed', pose: 'holdPhone', fx: 'exclaim' });
            wakeOverlay('SPEAKING', `Bos, pengingat: ${String(p.title || 'Agenda Penting')}`);
            scheduleAutoHide(6500, true);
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
  }, [apiSecret, brainUrl, configReady, scheduleAutoHide, wakeOverlay]);

  useEffect(() => {
    if (!isTauri()) return;
    let unlistenHotkey: (() => void) | undefined;
    let unlistenTray: (() => void) | undefined;
    let unlistenAgy: (() => void) | undefined;

    void listen<{ ok: boolean; task: string; summary: string }>('piniance-agy-result', (ev) => {
      const ok = Boolean(ev.payload.ok);
      const summary = ev.payload.summary || ev.payload.task;
      playChime(ok ? [523.25, 659.25, 783.99] : [330, 261.63], 0.14);
      setExprOverride(
        ok
          ? { expression: 'wink', pose: 'okSign', fx: 'sparkle' }
          : { expression: 'worried', pose: 'shrug', fx: 'sweat' },
      );
      wakeOverlay(
        'IDLE',
        ok ? `Antigravity selesai: ${summary}` : `Antigravity gagal: ${summary}`,
        false,
      );

      // Voice-in-the-loop: inject Antigravity report into active Gemini Live DataChannel so PiNiance speaks it out loud!
      if (dcRef.current && dcRef.current.readyState === 'open') {
        try {
          dcRef.current.send(
            JSON.stringify({
              event_type: 'input',
              content: [
                {
                  type: 'text',
                  text: `[LAPORAN ANTIGRAVITY (${ok ? 'SELESAI' : 'GAGAL'}) untuk tugas "${ev.payload.task}"]: ${summary}. Sampaikan ringkasannya ke Bos sekarang dalam 1-2 kalimat santai.`,
                },
              ],
              mode: 'queue',
            }),
          );
        } catch {
          // Ignore DataChannel injection errors
        }
      }
      scheduleAutoHide(8500, true);
    }).then((fn) => {
      unlistenAgy = fn;
    });

    void listen<{ state: string }>('piniance-hotkey', (ev) => {
      if (ev.payload.state === 'pressed') {
        playChime([440], 0.08);
        setIsHolding(true);
        setExprOverride(null);
        wakeOverlay('LISTENING', 'Mendengarkan, Bos... (lepas Alt Kanan untuk kirim)');
        void ensureLiveSession(true);
      } else if (ev.payload.state === 'released') {
        setIsHolding(false);
        if (micMode === 'hold') {
          setMicEnabled(false);
          setPhase('THINKING');
          setCaption('Memproses suaramu, Bos...');
        }
      }
    }).then((fn) => {
      unlistenHotkey = fn;
    });

    void listen<{ action: string }>('piniance-tray', (ev) => {
      if (ev.payload.action === 'preview_overlay') {
        playChime([523.25, 659.25], 0.12);
        wakeOverlay('LISTENING', 'Preview aktif (Click-Through). Tahan Alt Kanan untuk ngobrol, Bos!', false);
        scheduleAutoHide(5000, true);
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
          scheduleAutoHide(4500, true);
          return next;
        });
      }
    }).then((fn) => {
      unlistenTray = fn;
    });

    return () => {
      unlistenHotkey?.();
      unlistenTray?.();
      unlistenAgy?.();
    };
  }, [ensureLiveSession, hideFully, micMode, scheduleAutoHide, sessionState, setMicEnabled, wakeOverlay]);

  useEffect(() => {
    let rafId = 0;
    const render = (ms: number) => {
      const canvas = canvasRef.current;
      if (canvas && window.RadenianceRig) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const p = phaseRef.current;
          const ov = exprRef.current;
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
            expression: ov?.expression || expression,
            pose: ov?.pose || pose,
            motion: talking ? 'talk' : 'idle',
            blink: 'auto',
            speaking: talking,
            fx: ov?.fx || fx,
            shadow: false,
          });
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleAltSnap = (e: React.MouseEvent) => {
    if (!e.altKey) return;
    const order: Corner[] = ['bottom-right', 'bottom-left', 'top-left', 'top-right'];
    const next = order[(order.indexOf(corner) + 1) % order.length];
    setCorner(next);
    localStorage.setItem('piniance_corner', next);
  };

  const handleConfirmDecision = async (approve: boolean) => {
    const req = pendingConfirm;
    setPendingConfirm(null);
    if (approve && req && isTauri()) {
      if (req.kind === 'power') {
        await invoke('power_action', { action: req.payload, confirmed: true }).catch(() => undefined);
      } else {
        await invoke('dispatch_antigravity', {
          task: req.payload,
          confirmed: true,
          brainUrl,
          apiSecret,
        }).catch(() => undefined);
      }
    }
    setPhase('IDLE');
    void hideFully();
  };

  const auraActive = phase === 'LISTENING' || phase === 'SPEAKING' || isHolding;

  return (
    <div className="w-screen h-screen relative overflow-hidden bg-transparent">
      <div className={`ambient-edge-aura ${auraActive ? 'active' : 'idle'}`} />
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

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
          <div className="mt-3 pt-2.5 border-t border-white/10 space-y-2 text-[11px]">
            <div className="flex items-center gap-1.5">
              <input
                type="password"
                value={secretInput}
                onChange={(e) => setSecretInput(e.target.value)}
                placeholder="API Secret (fallback manual)"
                className="flex-1 min-w-0 px-2.5 py-1 rounded-full bg-white/10 border border-white/15 text-[11px] text-white placeholder:text-white/40 outline-none focus:border-[#3eb4d4]"
              />
              <button
                type="button"
                onClick={() => {
                  const clean = secretInput.trim() || 'dev-local-secret';
                  localStorage.setItem('piniance_api_secret', clean);
                  setApiSecret(clean);
                  setCaption('API Secret disimpan, menyambungkan ulang...');
                }}
                className="px-2.5 py-1 rounded-full bg-[#3eb4d4]/25 hover:bg-[#3eb4d4]/40 text-[#3eb4d4] font-medium cursor-pointer shrink-0"
              >
                Simpan
              </button>
            </div>
            <div className="flex items-center justify-between gap-2">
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
          </div>
        )}
      </div>
    </div>
  );
}
