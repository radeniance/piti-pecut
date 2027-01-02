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
  kind: 'antigravity' | 'power' | 'skydive';
  label: string;
  payload: string;
}

interface SkyDiveCursor {
  visible: boolean;
  nx: number;
  ny: number;
  state: 'moving' | 'clicking' | 'typing' | 'thinking' | 'confirm' | 'hidden';
  label: string;
  step: number;
  max_steps: number;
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
function playChime(freqs: number[], dur = 0.13, enabled = true) {
  if (!enabled) return;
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
  const [hotkeyLabel, setHotkeyLabel] = useState<string>('Ctrl+Shift+Space');
  const [autoHideMs, setAutoHideMs] = useState<number>(
    () => Math.max(2, Number(localStorage.getItem('piniance_autohide_sec') || '5')) * 1000,
  );
  const [chimeEnabled, setChimeEnabled] = useState<boolean>(
    () => localStorage.getItem('piniance_chime_enabled') !== 'false',
  );
  const [auraEnabled, setAuraEnabled] = useState<boolean>(
    () => localStorage.getItem('piniance_aura_enabled') !== 'false',
  );

  const [visible, setVisible] = useState(false);
  const [micMode, setMicMode] = useState<MicMode>(
    () => (localStorage.getItem('piniance_mic_mode') as MicMode) || 'hold',
  );
  const [isHolding, setIsHolding] = useState(false);
  const [sessionState, setSessionState] = useState<'OFF' | 'CONNECTING' | 'LIVE'>('OFF');
  const [speaking, setSpeaking] = useState(false);
  const [phase, setPhase] = useState<OverlayPhase>('IDLE');
  const [caption, setCaption] = useState('Tahan Ctrl+Shift+Space untuk ngobrol, Bos.');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [exprOverride, setExprOverride] = useState<ExprOverride | null>(null);
  const [skyRunning, setSkyRunning] = useState(false);
  const [skyCursor, setSkyCursor] = useState<SkyDiveCursor>({
    visible: false,
    nx: 500,
    ny: 500,
    state: 'hidden',
    label: '',
    step: 0,
    max_steps: 35,
  });

  const [brainUrl, setBrainUrl] = useState(
    () => localStorage.getItem('piniance_api_base') || 'http://localhost:8090',
  );
  const [apiSecret, setApiSecret] = useState(
    () => localStorage.getItem('piniance_api_secret') || 'dev-local-secret',
  );
  const [configReady, setConfigReady] = useState(() => !isTauri());

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cursorHeadRef = useRef<HTMLCanvasElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const hideTimerRef = useRef<number>(0);

  const phaseRef = useRef<OverlayPhase>(phase);
  const visibleRef = useRef<boolean>(visible);
  const speakingRef = useRef<boolean>(speaking);
  const holdingRef = useRef<boolean>(isHolding);
  const pendingConfirmRef = useRef<PendingConfirm | null>(pendingConfirm);
  const exprRef = useRef<ExprOverride | null>(exprOverride);
  const skyCursorRef = useRef<SkyDiveCursor>(skyCursor);
  const skyRunningRef = useRef<boolean>(skyRunning);
  const recentLinesRef = useRef<string[]>([]);
  const desiredMicRef = useRef<boolean>(false);
  const sessionStateRef = useRef<'OFF' | 'CONNECTING' | 'LIVE'>(sessionState);
  const chimeRef = useRef<boolean>(chimeEnabled);
  const autoHideMsRef = useRef<number>(autoHideMs);
  const micModeRef = useRef<MicMode>(micMode);
  const hotkeyLabelRef = useRef<string>(hotkeyLabel);
  const transcriptsRef = useRef<Map<string, { source: string; text: string }>>(new Map());

  phaseRef.current = phase;
  visibleRef.current = visible;
  speakingRef.current = speaking;
  holdingRef.current = isHolding;
  pendingConfirmRef.current = pendingConfirm;
  exprRef.current = exprOverride;
  skyCursorRef.current = skyCursor;
  skyRunningRef.current = skyRunning;
  sessionStateRef.current = sessionState;
  chimeRef.current = chimeEnabled;
  autoHideMsRef.current = autoHideMs;
  micModeRef.current = micMode;
  hotkeyLabelRef.current = hotkeyLabel;

  const emitLog = useCallback((tag: string, detail: string) => {
    if (!isTauri()) return;
    void invoke('emit_desktop_sync', {
      event: 'piniance-overlay-log',
      payload: { tag, detail },
    }).catch(() => undefined);
  }, []);

  const notifyConfirmToControl = useCallback((req: PendingConfirm | null) => {
    if (!isTauri()) return;
    void invoke('emit_desktop_sync', {
      event: 'piniance-confirm-request',
      payload: req,
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    void invoke<{ brain_url?: string | null; api_secret?: string | null }>('get_runtime_config')
      .then((cfg) => {
        if (cfg.brain_url) setBrainUrl(cfg.brain_url);
        if (cfg.api_secret) setApiSecret(cfg.api_secret);
      })
      .catch(() => undefined)
      .finally(() => setConfigReady(true));

    const savedHk = localStorage.getItem('piniance_ptt_hotkey') || 'ctrl_shift_space';
    void invoke<string>('set_ptt_hotkey', { preset: savedHk })
      .then((lbl) => setHotkeyLabel(lbl))
      .catch(() => undefined);
  }, []);

  const hideFully = useCallback(async () => {
    setVisible(false);
    setExprOverride(null);
    setPhase('IDLE');
    // Keep the transparent overlay window mounted if SkyDive Sakura Pink frame/cursor is active!
    if (isTauri() && !skyCursorRef.current.visible && !skyRunningRef.current) {
      await invoke('hide_overlay').catch(() => undefined);
    }
  }, []);

  const scheduleAutoHide = useCallback(
    (delayMs?: number, forceIdle = false) => {
      window.clearTimeout(hideTimerRef.current);
      const wait = delayMs ?? autoHideMsRef.current;
      hideTimerRef.current = window.setTimeout(() => {
        if (holdingRef.current || speakingRef.current) return;
        if (forceIdle && phaseRef.current !== 'CONFIRM_GATE') {
          setPhase('IDLE');
          void hideFully();
        } else if (phaseRef.current === 'IDLE') {
          void hideFully();
        }
      }, wait);
    },
    [hideFully],
  );

  const wakeOverlay = useCallback((nextPhase: OverlayPhase, nextCaption: string) => {
    window.clearTimeout(hideTimerRef.current);
    setVisible(true);
    setPhase(nextPhase);
    setCaption(nextCaption);
    if (isTauri()) {
      // Strictly pure click-through always!
      void invoke('show_overlay', { clickThrough: true }).catch(() => undefined);
    }
  }, []);

  const setMicEnabled = useCallback((enabled: boolean) => {
    desiredMicRef.current = enabled;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }, []);

  const executePendingDecision = useCallback(
    async (approve: boolean, overrideReq?: PendingConfirm) => {
      const req = overrideReq ?? pendingConfirmRef.current;
      setPendingConfirm(null);
      notifyConfirmToControl(null);
      if (!req) {
        return { ok: false, message: 'Tidak ada aksi sensitif yang menunggu konfirmasi.' };
      }
      if (req.kind === 'skydive') {
        if (isTauri()) {
          await invoke('skydive_resolve_confirm', { approve }).catch(() => undefined);
        }
        wakeOverlay(approve ? 'THINKING' : 'IDLE', approve ? `SkyDive dilanjutkan: ${req.payload}` : 'Aksi SkyDive dibatalkan, Bos.');
        scheduleAutoHide(3500, true);
        return {
          ok: true,
          status: approve ? 'approved' : 'cancelled',
          message: approve ? 'SkyDive dilanjutkan.' : 'Aksi SkyDive dibatalkan oleh Bos.',
        };
      }
      if (!approve) {
        wakeOverlay('IDLE', 'Aksi sensitif dibatalkan, Bos.');
        scheduleAutoHide(4000, true);
        return { ok: true, status: 'cancelled', message: 'Aksi dibatalkan oleh Bos.' };
      }
      let result: Record<string, unknown> = { ok: true };
      if (isTauri()) {
        if (req.kind === 'power') {
          result = await invoke<Record<string, unknown>>('power_action', {
            action: req.payload,
            confirmed: true,
          }).catch((e) => ({ ok: false, error: String(e) }));
        } else {
          result = await invoke<Record<string, unknown>>('dispatch_antigravity', {
            task: req.payload,
            confirmed: true,
            brainUrl,
            apiSecret,
          }).catch((e) => ({ ok: false, error: String(e) }));
        }
      }
      wakeOverlay('THINKING', `Dikonfirmasi: ${req.payload}`);
      scheduleAutoHide(4500, true);
      return result;
    },
    [apiSecret, brainUrl, notifyConfirmToControl, scheduleAutoHide, wakeOverlay],
  );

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
              playChime([523.25, 659.25], 0.11, chimeRef.current);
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
                scheduleAutoHide(undefined, true);
              }
            }
            if (et === 'error') {
              const errObj = (msg.error as Record<string, unknown>) || {};
              const errTxt = String(errObj.message || errObj.code || 'unknown');
              emitLog('GEMINI_ERR', errTxt);
              wakeOverlay('IDLE', `Gemini error: ${errTxt}`);
              scheduleAutoHide(undefined, true);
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
              if (entry && entry.text.trim()) {
                const who = entry.source === 'user' ? 'Bos' : 'PiNiance';
                recentLinesRef.current = [...recentLinesRef.current.slice(-14), `${who}: ${entry.text.trim()}`];
                if (entry.source === 'model') {
                  setCaption(entry.text.trim());
                  // Trigger silent Hermes background reflection every 4 completed dialogue turns
                  if (recentLinesRef.current.length >= 4 && recentLinesRef.current.length % 4 === 0 && isTauri()) {
                    void invoke('trigger_brain_reflection', {
                      brainUrl,
                      apiSecret,
                      transcript: recentLinesRef.current,
                      force: false,
                    }).catch(() => undefined);
                  }
                }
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
                emitLog('OPEN_APP', apps.join(', '));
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
                emitLog('CLOSE_APP', apps.join(', '));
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
                  emitLog('ACTIVE_WIN', String(toolResult.title || 'unknown'));
                }
              } else if (name === 'browser_pilot') {
                const action = String(args.action || '');
                const query = typeof args.query === 'string' ? args.query : undefined;
                const url = typeof args.url === 'string' ? args.url : undefined;
                emitLog('BROWSER_PILOT', `${action} ${query || url || ''}`.trim());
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
                toolResult = await executePendingDecision(Boolean(args.approve));
              } else if (name === 'open_url') {
                const url = String(args.url || '').trim();
                emitLog('OPEN_URL', url);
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
                emitLog('MEDIA', action);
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
                    const req: PendingConfirm = { kind: 'power', label: resObj.message, payload: action };
                    setPendingConfirm(req);
                    notifyConfirmToControl(req);
                    wakeOverlay('CONFIRM_GATE', `${resObj.message} (Jawab via suara atau Control Center)`);
                  }
                  toolResult = resObj;
                }
              } else if (name === 'skydive_gui') {
                const goal = String(args.goal || '').trim();
                const maxSteps = typeof args.max_steps === 'number' ? args.max_steps : 35;
                emitLog('SKYDIVE_VOICE', goal);
                if (isTauri()) {
                  toolResult = await invoke<Record<string, unknown>>('skydive_start', {
                    goal,
                    maxSteps,
                    brainUrl,
                    apiSecret,
                  }).catch((e) => ({ ok: false, message: String(e) }));
                  if (toolResult.ok !== false) {
                    setSkyRunning(true);
                    setExprOverride({ expression: 'wink', pose: 'present', fx: 'sparkle' });
                    wakeOverlay('THINKING', `SkyDive: ${goal} (klik STOP di atas atau Esc×2)`);
                    scheduleAutoHide(3200, true);
                  } else {
                    wakeOverlay('IDLE', String(toolResult.message || 'SkyDive gagal dimulai'));
                    scheduleAutoHide(4500, true);
                  }
                }
              } else if (name === 'delegate_to_antigravity') {
                const task = String(args.task || '');
                emitLog('AGY_DISPATCH', task);
                if (isTauri()) {
                  const resObj = await invoke<{ status: string; message: string }>('dispatch_antigravity', {
                    task,
                    confirmed: false,
                    brainUrl,
                    apiSecret,
                  });
                  if (resObj.status === 'confirmation_required') {
                    const req: PendingConfirm = { kind: 'antigravity', label: resObj.message, payload: task };
                    setPendingConfirm(req);
                    notifyConfirmToControl(req);
                    wakeOverlay('CONFIRM_GATE', `${resObj.message} (Jawab via suara atau Control Center)`);
                  } else if (resObj.status === 'queued_local') {
                    wakeOverlay('IDLE', resObj.message);
                    scheduleAutoHide(undefined, true);
                  } else {
                    setExprOverride({ expression: 'thinking', pose: 'chinThink', fx: 'idea' });
                    wakeOverlay('THINKING', `Antigravity sedang kerja: ${task}`);
                    scheduleAutoHide(undefined, true);
                  }
                  toolResult = resObj;
                }
              } else {
                emitLog('BRAIN_TOOL', name);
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
        emitLog('LIVE_VOICE', 'WebRTC gemini-live-1 terhubung');
        if (desiredMicRef.current) {
          wakeOverlay('LISTENING', `Mendengarkan, Bos... (lepas ${hotkeyLabelRef.current} untuk kirim)`);
        }
      } catch (err) {
        sessionStateRef.current = 'OFF';
        setSessionState('OFF');
        const message = err instanceof Error ? err.message : String(err);
        emitLog('LIVE_ERR', message);
        wakeOverlay('IDLE', `Live Voice belum siap: ${message}`);
        scheduleAutoHide(undefined, true);
      }
    },
    [apiSecret, brainUrl, emitLog, executePendingDecision, notifyConfirmToControl, scheduleAutoHide, setMicEnabled, wakeOverlay],
  );

  // Persistent WebSocket to PiNiance Brain: executes remote commands from Phone PWA on this laptop!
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
        ws.onopen = () => emitLog('WS_AGENT', `Terhubung ke ${brainUrl}`);
        ws.onmessage = async (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type?: string; payload?: Record<string, unknown> };
          const p = msg.payload || {};

          if (msg.type === 'open_meeting_url' && p.meeting_url) {
            playChime([523.25, 659.25], 0.14, chimeRef.current);
            wakeOverlay('SPEAKING', 'Welcome back Bos! Membuka link Meet...');
            if (isTauri()) await invoke('open_url', { url: String(p.meeting_url) }).catch(() => undefined);
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'laptop_open_app' && Array.isArray(p.apps)) {
            const apps = p.apps.map(String);
            emitLog('REMOTE_OPEN', apps.join(', '));
            playChime([523.25, 659.25], 0.12, chimeRef.current);
            setExprOverride({ expression: 'wink', pose: 'okSign', fx: 'ok' });
            wakeOverlay('SPEAKING', `Membuka ${apps.join(', ')} di laptop, Bos!`);
            if (isTauri()) await invoke('open_app', { apps }).catch(() => undefined);
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'laptop_close_app' && Array.isArray(p.apps)) {
            const apps = p.apps.map(String);
            emitLog('REMOTE_CLOSE', apps.join(', '));
            playChime([440, 349.23], 0.12, chimeRef.current);
            setExprOverride({ expression: 'wink', pose: 'okSign', fx: 'ok' });
            wakeOverlay('SPEAKING', `Menutup ${apps.join(', ')} di laptop, Bos!`);
            if (isTauri()) await invoke('close_app', { apps }).catch(() => undefined);
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'laptop_open_url' && p.url) {
            emitLog('REMOTE_URL', String(p.url));
            playChime([523.25, 659.25], 0.12, chimeRef.current);
            wakeOverlay('SPEAKING', 'Membuka link di browser laptop...');
            if (isTauri()) await invoke('open_url', { url: String(p.url) }).catch(() => undefined);
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'laptop_browser_pilot' && p.action) {
            emitLog('REMOTE_PILOT', `${String(p.action)} ${String(p.query || p.url || '')}`.trim());
            playChime([523.25, 659.25], 0.12, chimeRef.current);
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
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'laptop_media_control' && p.action) {
            emitLog('REMOTE_MEDIA', String(p.action));
            wakeOverlay('SPEAKING', `Media: ${String(p.action)}`);
            if (isTauri()) await invoke('media_control', { action: String(p.action) }).catch(() => undefined);
            scheduleAutoHide(3500, true);
          } else if (msg.type === 'laptop_power_action' && p.action && p.confirmed) {
            wakeOverlay('SPEAKING', `Menjalankan ${String(p.action)} laptop, Bos...`);
            if (isTauri()) await invoke('power_action', { action: String(p.action), confirmed: true }).catch(() => undefined);
          } else if (msg.type === 'laptop_skydive_gui' && p.goal) {
            const goal = String(p.goal);
            const maxSteps = typeof p.max_steps === 'number' ? p.max_steps : 35;
            emitLog('REMOTE_SKYDIVE', goal);
            playChime([523.25, 659.25], 0.12, chimeRef.current);
            setSkyRunning(true);
            setExprOverride({ expression: 'wink', pose: 'present', fx: 'sparkle' });
            wakeOverlay('THINKING', `SkyDive: ${goal} (klik STOP di atas atau Esc×2)`);
            if (isTauri()) {
              await invoke('skydive_start', { goal, maxSteps, brainUrl, apiSecret }).catch(() => undefined);
            }
            scheduleAutoHide(3200, true);
          } else if (msg.type === 'delegate_antigravity' && p.task) {
            emitLog('REMOTE_AGY', String(p.task));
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
            scheduleAutoHide(undefined, true);
          } else if (msg.type === 'item_updated' && (p.status === 'NOTIFYING' || p.status === 'ESCALATED_CALL')) {
            playChime([587.33, 880, 1174.66], 0.16, chimeRef.current);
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
  }, [apiSecret, brainUrl, configReady, emitLog, scheduleAutoHide, wakeOverlay]);

  // Listen for Rust Hotkey, Tray, Control Center Config Sync, Test Wake, Confirm Decision, and agy Result
  useEffect(() => {
    if (!isTauri()) return;
    const unsubs: (() => void)[] = [];

    void listen<Record<string, unknown>>('piniance-config-updated', (ev) => {
      const p = ev.payload || {};
      if (typeof p.corner === 'string') setCorner(p.corner as Corner);
      if (typeof p.ptt_label === 'string') setHotkeyLabel(p.ptt_label);
      if (typeof p.autohide_sec === 'number') setAutoHideMs(Math.max(2, p.autohide_sec) * 1000);
      if (typeof p.chime_enabled === 'boolean') setChimeEnabled(p.chime_enabled);
      if (typeof p.aura_enabled === 'boolean') setAuraEnabled(p.aura_enabled);
      if (typeof p.brain_url === 'string' && p.brain_url) setBrainUrl(p.brain_url);
      if (typeof p.api_secret === 'string' && p.api_secret) setApiSecret(p.api_secret);
      if (p.mic_mode === 'hold' || p.mic_mode === 'handsfree') {
        setMicMode(p.mic_mode);
        if (sessionStateRef.current === 'LIVE') {
          setMicEnabled(p.mic_mode === 'handsfree');
        }
      }
    }).then((fn) => unsubs.push(fn));

    void listen('piniance-test-wake', () => {
      playChime([523.25, 659.25], 0.11, chimeRef.current);
      setExprOverride({ expression: 'wink', pose: 'present', fx: 'sparkle' });
      wakeOverlay('SPEAKING', `Overlay HUD aktif (Pure Click-Through · ${hotkeyLabelRef.current})`);
      scheduleAutoHide(undefined, true);
    }).then((fn) => unsubs.push(fn));

    void listen('piniance-test-hide', () => {
      void hideFully();
    }).then((fn) => unsubs.push(fn));

    void listen<{ approve: boolean; kind: 'antigravity' | 'power' | 'skydive'; payload: string }>(
      'piniance-confirm-decision',
      (ev) => {
        void executePendingDecision(ev.payload.approve, {
          kind: ev.payload.kind,
          label: ev.payload.payload,
          payload: ev.payload.payload,
        });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<PendingConfirm | null>('piniance-confirm-request', (ev) => {
      if (ev.payload && ev.payload.kind === 'skydive') {
        setPendingConfirm(ev.payload);
        playChime([587.33, 440], 0.14, chimeRef.current);
        wakeOverlay('CONFIRM_GATE', `${ev.payload.label} (Bilang "ya/batal" atau klik di Control Center)`);
      } else if (!ev.payload && pendingConfirmRef.current?.kind === 'skydive') {
        setPendingConfirm(null);
      }
    }).then((fn) => unsubs.push(fn));

    void listen<{ running?: boolean }>('piniance-skydive-status', (ev) => {
      if (typeof ev.payload?.running === 'boolean') {
        setSkyRunning(ev.payload.running);
        if (!ev.payload.running && !visibleRef.current && phaseRef.current === 'IDLE') {
          void invoke('hide_overlay').catch(() => undefined);
        }
      }
    }).then((fn) => unsubs.push(fn));

    void listen<SkyDiveCursor>('piniance-skydive-cursor', (ev) => {
      const next = ev.payload;
      setSkyCursor(next);
      if (!next.visible && !skyRunningRef.current && !visibleRef.current && phaseRef.current === 'IDLE') {
        void invoke('hide_overlay').catch(() => undefined);
      }
    }).then((fn) => unsubs.push(fn));

    void listen<{ ok: boolean; goal: string; steps: number; summary: string }>('piniance-skydive-result', (ev) => {
      const ok = Boolean(ev.payload.ok);
      const summary = ev.payload.summary || ev.payload.goal;
      setSkyRunning(false);
      setSkyCursor((prev) => ({ ...prev, visible: false, state: 'hidden' }));
      emitLog(ok ? 'SKYDIVE_DONE' : 'SKYDIVE_STOP', summary.slice(0, 140));
      playChime(ok ? [523.25, 659.25, 783.99] : [330, 261.63], 0.14, chimeRef.current);
      setExprOverride(
        ok
          ? { expression: 'wink', pose: 'okSign', fx: 'sparkle' }
          : { expression: 'worried', pose: 'shrug', fx: 'sweat' },
      );
      wakeOverlay('IDLE', ok ? `SkyDive selesai: ${summary}` : `SkyDive berhenti: ${summary}`);

      if (dcRef.current && dcRef.current.readyState === 'open') {
        try {
          dcRef.current.send(
            JSON.stringify({
              event_type: 'input',
              content: [
                {
                  type: 'text',
                  text: `[LAPORAN SKYDIVE (${ok ? 'SELESAI' : 'BERHENTI'} dalam ${ev.payload.steps} langkah) untuk "${ev.payload.goal}"]: ${summary}. Sampaikan ringkasannya ke Bos sekarang dalam 1 kalimat singkat.`,
                },
              ],
              mode: 'queue',
            }),
          );
        } catch {
          // Ignore DataChannel injection errors
        }
      }
      scheduleAutoHide(6500, true);
    }).then((fn) => unsubs.push(fn));

    void listen<{ ok: boolean; task: string; summary: string }>('piniance-agy-result', (ev) => {
      const ok = Boolean(ev.payload.ok);
      const summary = ev.payload.summary || ev.payload.task;
      emitLog(ok ? 'AGY_DONE' : 'AGY_FAIL', summary.slice(0, 140));
      playChime(ok ? [523.25, 659.25, 783.99] : [330, 261.63], 0.14, chimeRef.current);
      setExprOverride(
        ok
          ? { expression: 'wink', pose: 'okSign', fx: 'sparkle' }
          : { expression: 'worried', pose: 'shrug', fx: 'sweat' },
      );
      wakeOverlay('IDLE', ok ? `Antigravity selesai: ${summary}` : `Antigravity gagal: ${summary}`);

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
    }).then((fn) => unsubs.push(fn));

    void listen<{ state: string; label?: string }>('piniance-hotkey', (ev) => {
      const lbl = ev.payload.label || hotkeyLabelRef.current;
      if (ev.payload.state === 'pressed') {
        playChime([440], 0.08, chimeRef.current);
        setIsHolding(true);
        setExprOverride(null);
        wakeOverlay('LISTENING', `Mendengarkan, Bos... (lepas ${lbl} untuk kirim)`);
        void ensureLiveSession(true);
      } else if (ev.payload.state === 'released') {
        setIsHolding(false);
        if (micModeRef.current === 'hold') {
          setMicEnabled(false);
          setPhase('THINKING');
          setCaption('Memproses suaramu, Bos...');
        }
      }
    }).then((fn) => unsubs.push(fn));

    void listen<{ action: string }>('piniance-tray', (ev) => {
      if (ev.payload.action === 'toggle_mode') {
        setMicMode((prev) => {
          const next = prev === 'hold' ? 'handsfree' : 'hold';
          localStorage.setItem('piniance_mic_mode', next);
          if (sessionStateRef.current === 'LIVE') {
            setMicEnabled(next === 'handsfree');
          }
          wakeOverlay(
            next === 'handsfree' ? 'LISTENING' : 'IDLE',
            `Mode diubah ke ${next === 'handsfree' ? 'Hands-Free Live' : 'Hold-to-Talk'}`,
          );
          scheduleAutoHide(undefined, true);
          return next;
        });
      }
    }).then((fn) => unsubs.push(fn));

    return () => {
      unsubs.forEach((fn) => fn());
    };
  }, [emitLog, ensureLiveSession, executePendingDecision, hideFully, scheduleAutoHide, setMicEnabled, wakeOverlay]);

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

      // Draw tiny RadenianceRig badge beside Sakura Pink SkyDive cursor ONLY while SkyDive is active
      const curCanvas = cursorHeadRef.current;
      if (curCanvas && skyCursorRef.current.visible && window.RadenianceRig) {
        const cctx = curCanvas.getContext('2d');
        if (cctx) {
          cctx.clearRect(0, 0, curCanvas.width, curCanvas.height);
          const st = skyCursorRef.current.state;
          window.RadenianceRig.draw(cctx, {
            x: curCanvas.width / 2,
            y: curCanvas.height + 4,
            scale: 0.34,
            t: ms / 1000,
            framing: 'bust',
            expression: st === 'confirm' ? 'surprised' : st === 'clicking' ? 'wink' : 'happy',
            pose: 'idle',
            motion: 'idle',
            blink: 'auto',
            speaking: st === 'clicking' || st === 'typing',
            fx: 'none',
            shadow: false,
          });
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const auraActive = auraEnabled && (phase === 'LISTENING' || phase === 'SPEAKING' || isHolding || skyRunning || skyCursor.visible);
  const cursorPxX = Math.round((skyCursor.nx / 1000) * (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const cursorPxY = Math.round((skyCursor.ny / 1000) * (typeof window !== 'undefined' ? window.innerHeight : 720));

  return (
    <div className="w-screen h-screen relative overflow-hidden bg-transparent pointer-events-none select-none">
      <div className={`ambient-edge-aura ${auraActive ? 'active' : 'idle'}`} />
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {/* Antigravity-Style Sakura Pink Active Frame while SkyDive drives (100% Pure Click-Through) */}
      {(skyRunning || skyCursor.visible) && (
        <div className="fixed inset-0 z-40 pointer-events-none border-[3px] border-[#ee6b98] shadow-[inset_0_0_28px_rgba(238,107,152,0.36)] transition-opacity duration-200" />
      )}

      {/* Full-Desktop Sakura Pink PiNiance SkyDive Cursor (100% Pure Click-Through) */}
      <div
        className={`fixed top-0 left-0 z-50 pointer-events-none transition-opacity duration-150 ${
          skyCursor.visible ? 'opacity-100' : 'opacity-0'
        }`}
        style={{
          transform: `translate3d(${cursorPxX}px, ${cursorPxY}px, 0)`,
          willChange: 'transform',
        }}
      >
        {/* Expanding click or confirm ripple centered at pointer tip */}
        {(skyCursor.state === 'clicking' || skyCursor.state === 'confirm') && (
          <div
            className={`absolute -top-4 -left-4 w-8 h-8 rounded-full border-2 animate-ping ${
              skyCursor.state === 'confirm' ? 'border-[#f59e0b]' : 'border-[#ee6b98]'
            }`}
          />
        )}

        {/* Sakura Pink SVG Arrow Pointer */}
        <svg
          width="28"
          height="28"
          viewBox="0 0 28 28"
          fill="none"
          className="drop-shadow-[0_2px_6px_rgba(238,107,152,0.75)]"
        >
          <path
            d="M3 2L22 12.5L13.2 15.2L9.5 23.5L3 2Z"
            fill="#EE6B98"
            stroke="#0C0F14"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>

        {/* Mini PiNiance Head + Technical Monolith Step Pill */}
        <div className="mt-0.5 ml-4 inline-flex items-center gap-2 px-2 py-1 rounded-[2px] border border-[#ee6b98]/80 bg-[#0e1218]/94 text-[#f2f4f7] shadow-xl max-w-[280px]">
          <div className="w-6 h-6 rounded-full border border-[#ee6b98] bg-[#161c24] overflow-hidden shrink-0">
            <canvas ref={cursorHeadRef} width={44} height={44} className="w-6 h-6 block" />
          </div>
          <div className="min-w-0 font-mono">
            <div className="text-[10px] leading-none text-[#3eb4d4] font-semibold">
              SKYDIVE #{skyCursor.step} · ESC×2 STOP
            </div>
            <div className="text-[11px] leading-tight text-white truncate mt-0.5">
              {skyCursor.label || 'Mengendalikan layar...'}
            </div>
          </div>
        </div>
      </div>

      {/* Sharp Technical Monolith Pure Click-Through HUD Pill */}
      <div
        className={`fixed z-20 ${CORNER_CLASSES[corner]} w-[348px] rounded-[2px] border border-white/15 bg-[#0e1218]/94 backdrop-blur-md text-[#f2f4f7] p-3 shadow-2xl transition-all duration-300 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-3'
        }`}
      >
        <div className="flex items-center gap-3">
          <div className="w-16 h-16 rounded-[2px] bg-[#161c24] border border-white/10 shrink-0 overflow-hidden flex items-center justify-center">
            <canvas ref={canvasRef} width={88} height={88} className="w-16 h-16 block" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2 font-mono">
              <span className="text-[11px] font-semibold tracking-wider text-[#ee6b98]">
                {phase === 'IDLE' ? 'PINIANCE' : phase.replace('_', ' ')}
              </span>
              <span className="text-[10px] px-1.5 py-0.5 border border-[#3eb4d4]/40 bg-[#3eb4d4]/10 text-[#3eb4d4] truncate">
                {micMode === 'hold' ? hotkeyLabel : 'Hands-Free'}
              </span>
            </div>
            <p className="text-xs text-[#e5e9f0] leading-snug line-clamp-3">{caption}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
