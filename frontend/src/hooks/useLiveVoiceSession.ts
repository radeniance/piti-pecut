import { useCallback, useEffect, useRef, useState } from 'react';
import { brainApi } from '../lib/api';
import { playHoldStart, playNotificationChime, playReplyReady } from '../lib/sound';
import type { AvatarExpressionOverride, AvatarMood, LiveQuotaInfo, TrackedItem } from '../types';

export interface SessionUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export interface TranscriptEntry {
  speaker: 'PiNiance' | 'Bos' | 'System';
  text: string;
}

export interface PendingConfirmAction {
  toolName: 'delegate_to_antigravity' | 'power_action';
  label: string;
  args: Record<string, unknown>;
}

export type MicMode = 'hold' | 'handsfree';
export type LiveVoiceStatus = 'IDLE' | 'CONNECTING' | 'LIVE' | 'ERROR';

export interface LiveVoiceController {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  status: LiveVoiceStatus;
  micMode: MicMode;
  setMicMode: (mode: MicMode) => void;
  isHolding: boolean;
  speaking: boolean;
  micLive: boolean;
  auraActive: boolean;
  avatarMood: AvatarMood;
  liveExpr: AvatarExpressionOverride | null;
  toolBadge: string;
  errorMsg: string;
  pendingConfirm: PendingConfirmAction | null;
  usage: SessionUsage;
  quotaErrorBanner: string;
  transcript: TranscriptEntry[];
  latestSpoken?: string;
  ctxLimit: number;
  dailyLimit: number;
  sessionsToday: number;
  ctxPct: number;
  rpdPct: number;
  isLowQuota: boolean;
  startSession: (startUnmuted: boolean) => Promise<void>;
  cleanup: () => void;
  handleBodyHoldStart: () => void;
  handleBodyHoldEnd: () => void;
  resolvePendingConfirm: (approve: boolean) => Promise<void>;
}

interface Options {
  activeItem?: TrackedItem;
  voiceName: string;
  liveQuota?: LiveQuotaInfo;
  onRefresh: () => void;
}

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

export function useLiveVoiceSession({
  activeItem,
  voiceName,
  liveQuota,
  onRefresh,
}: Options): LiveVoiceController {
  const [status, setStatus] = useState<LiveVoiceStatus>('IDLE');
  const [micMode, setMicMode] = useState<MicMode>('hold');
  const [isHolding, setIsHolding] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [liveExpr, setLiveExpr] = useState<AvatarExpressionOverride | null>(null);
  const [toolBadge, setToolBadge] = useState('expression: neutral · pose: idle');
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [usage, setUsage] = useState<SessionUsage>({
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
  });
  const [quotaWarned, setQuotaWarned] = useState(false);
  const [quotaErrorBanner, setQuotaErrorBanner] = useState('');
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([
    {
      speaker: 'System',
      text: 'Audio-only persistent gemini-live-1 (auto-suspend 0 token saat diam). Tahan badan PiNiance untuk mulai ngobrol, Bos!',
    },
  ]);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const micModeRef = useRef<MicMode>(micMode);
  const statusRef = useRef<LiveVoiceStatus>(status);
  const pendingConfirmRef = useRef<PendingConfirmAction | null>(pendingConfirm);
  const quotaWarnedRef = useRef<boolean>(quotaWarned);
  const ctxLimitRef = useRef<number>(liveQuota?.context_limit || 131072);
  const transcriptLinesRef = useRef<string[]>([]);
  const transcriptsRef = useRef<Map<string, { source: string; text: string }>>(new Map());

  micModeRef.current = micMode;
  statusRef.current = status;
  pendingConfirmRef.current = pendingConfirm;
  quotaWarnedRef.current = quotaWarned;
  ctxLimitRef.current = liveQuota?.context_limit || 131072;

  const appendLine = useCallback((speaker: TranscriptEntry['speaker'], text: string) => {
    if (speaker === 'Bos' || speaker === 'PiNiance') {
      transcriptLinesRef.current = [...transcriptLinesRef.current.slice(-14), `${speaker}: ${text}`];
    }
    setTranscript((prev) => [...prev.slice(-24), { speaker, text }]);
  }, []);

  const setMicEnabled = useCallback((enabled: boolean) => {
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }, []);

  const cleanup = useCallback(() => {
    // Silent Hermes-Lite auto-reflection when ending an active conversation with >= 2 dialogue lines
    if (transcriptLinesRef.current.length >= 2) {
      const snapshot = [...transcriptLinesRef.current];
      transcriptLinesRef.current = [];
      void brainApi.reflectSession(snapshot, false).catch(() => undefined);
    }
    dcRef.current?.close();
    dcRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setSpeaking(false);
    setIsHolding(false);
    setLiveExpr(null);
    setPendingConfirm(null);
    setUsage({ totalTokens: 0, inputTokens: 0, outputTokens: 0, thoughtTokens: 0 });
    setQuotaWarned(false);
    setQuotaErrorBanner('');
    setToolBadge('expression: neutral · pose: idle');
    setStatus('IDLE');
  }, []);

  useEffect(() => cleanup, [cleanup]);

  useEffect(() => {
    if (status !== 'LIVE') return;
    setMicEnabled(micMode === 'handsfree' ? true : isHolding);
  }, [micMode, isHolding, status, setMicEnabled]);

  const sendToolResult = useCallback(
    (callId: string, name: string, result: Record<string, unknown>, isError = false) => {
      dcRef.current?.send(
        JSON.stringify({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: isError,
          result,
        }),
      );
    },
    [],
  );

  const startSession = useCallback(
    async (startUnmuted: boolean) => {
      if (statusRef.current === 'LIVE' || statusRef.current === 'CONNECTING') {
        setMicEnabled(startUnmuted);
        return;
      }
      setErrorMsg('');
      setStatus('CONNECTING');
      appendLine('System', `Membuka sesi persistent gemini-live-1 (suara: ${voiceName || 'Puck'})...`);

      try {
        const creds = await brainApi.createLiveSession(activeItem?.id, 'pwa_webrtc_voice');
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        mediaStream.getAudioTracks().forEach((t) => {
          t.enabled = startUnmuted || micModeRef.current === 'handsfree';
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

        const handleDataEvent = async (channel: RTCDataChannel, rawData: unknown) => {
          try {
            const decoded = await decodeDataChannelPayload(rawData);
            if (!decoded) return;
            const msg = JSON.parse(decoded) as Record<string, unknown>;
            const et = String(msg.event_type || '');
            if (et === 'output.audio.start') {
              setSpeaking(true);
              playReplyReady();
            }
            if (et === 'output.audio.stop' || et === 'output.interrupted') {
              setSpeaking(false);
            }
            if (et === 'interaction.status_update') {
              const st = String(msg.status || '');
              if (st === 'idle' || st === 'failed' || st === 'cancelled') {
                setSpeaking(false);
              }
              const rawUsage = msg.usage as Record<string, unknown> | undefined;
              if (rawUsage && typeof rawUsage === 'object') {
                const nextIn = Number(rawUsage.total_input_tokens || 0);
                const nextOut = Number(rawUsage.total_output_tokens || 0);
                const nextThought = Number(rawUsage.total_thought_tokens || 0);
                const nextTotal = Number(rawUsage.total_tokens || nextIn + nextOut + nextThought);
                setUsage({
                  totalTokens: nextTotal,
                  inputTokens: nextIn,
                  outputTokens: nextOut,
                  thoughtTokens: nextThought,
                });
                const currentCtxLimit = ctxLimitRef.current;
                if (!quotaWarnedRef.current && nextIn >= currentCtxLimit * 0.75) {
                  setQuotaWarned(true);
                  playNotificationChime();
                  setLiveExpr({ expression: 'worried', pose: 'shrug', fx: 'sweat' });
                  appendLine(
                    'System',
                    `Whop whop! Konteks sesi udah ${Math.round((nextIn / currentCtxLimit) * 100)}% (${nextIn.toLocaleString()} / ${currentCtxLimit.toLocaleString()} token), Bos!`,
                  );
                }
              }
            }
            if (et === 'error') {
              const errObj = (msg.error as Record<string, unknown>) || {};
              const code = String(errObj.code || '');
              const text = String(errObj.message || code || 'unknown');
              if (
                code.includes('quota') ||
                code.includes('rate_limit') ||
                code.includes('too_many_requests') ||
                text.toLowerCase().includes('quota')
              ) {
                playNotificationChime();
                setQuotaErrorBanner(`Whop whop! Limit Free Tier tercapai (${code || 'quota'}): ${text}`);
                setLiveExpr({ expression: 'worried', pose: 'shrug', fx: 'sweat' });
              }
              appendLine('System', `Gemini error: ${text}`);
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
              }
            }
            if (et === 'output.transcript.stop') {
              const tid = String(msg.transcript_id || '');
              const entry = tid ? transcriptsRef.current.get(tid) : undefined;
              const finalText = entry?.text.trim() || (typeof msg.text === 'string' ? msg.text.trim() : '');
              const source = entry?.source || String(msg.source || 'model');
              if (finalText) {
                appendLine(source === 'user' ? 'Bos' : 'PiNiance', finalText);
              }
              if (tid) transcriptsRef.current.delete(tid);
            }
            if (et === 'function_call') {
              const name = String(msg.name || '');
              const callId = String(msg.call_id || '');
              const args = (msg.arguments as Record<string, unknown>) || {};

              const replyChannel = channel.readyState === 'open' ? channel : dcRef.current;
              const replyTool = (result: Record<string, unknown>, isError = false) => {
                if (replyChannel && replyChannel.readyState === 'open') {
                  replyChannel.send(
                    JSON.stringify({
                      event_type: 'function_result',
                      call_id: callId,
                      name,
                      is_error: isError,
                      result,
                    }),
                  );
                } else {
                  sendToolResult(callId, name, result, isError);
                }
              };

              if (name === 'set_avatar_expression') {
                const expr = typeof args.expression === 'string' ? args.expression : 'neutral';
                const pose = typeof args.pose === 'string' ? args.pose : undefined;
                const fx = typeof args.fx === 'string' ? args.fx : 'none';
                setLiveExpr({ expression: expr, pose, fx });
                setToolBadge(`expression: ${expr}${pose ? ` · pose: ${pose}` : ''}`);
                replyTool({ ok: true, expression: expr });
                return;
              }

              if (name === 'confirm_pending_action') {
                const approve = Boolean(args.approve);
                const pending = pendingConfirmRef.current;
                if (!pending) {
                  replyTool({ ok: false, message: 'Tidak ada aksi sensitif yang menunggu konfirmasi.' });
                  return;
                }
                setPendingConfirm(null);
                if (!approve) {
                  appendLine('System', `Dibatalkan lewat suara: ${pending.label}`);
                  setLiveExpr({ expression: 'neutral', pose: 'idle', fx: 'none' });
                  replyTool({ ok: true, status: 'cancelled' });
                  return;
                }
                try {
                  const res = await brainApi.executeLiveTool(pending.toolName, { ...pending.args, confirmed: true });
                  appendLine('System', `Dikonfirmasi lewat suara & dieksekusi: ${pending.label}`);
                  setLiveExpr({ expression: 'wink', pose: 'okSign', fx: 'ok' });
                  replyTool(res, res.ok === false);
                  onRefresh();
                } catch (confirmErr) {
                  replyTool({ ok: false, error: String(confirmErr) }, true);
                }
                return;
              }

              appendLine('System', `Aksi -> ${name}(${JSON.stringify(args)})`);
              setToolBadge(`${name} executing...`);
              try {
                const res = await brainApi.executeLiveTool(name, args);
                if (name === 'open_url' && res.open_in_browser && typeof res.url === 'string') {
                  window.open(res.url, '_blank', 'noopener');
                }
                if (
                  (name === 'delegate_to_antigravity' || name === 'power_action') &&
                  res.status === 'confirmation_required'
                ) {
                  setPendingConfirm({
                    toolName: name,
                    label: String(res.task || args.task || args.action || name),
                    args,
                  });
                  setLiveExpr({ expression: 'surprised', pose: 'pointUp', fx: 'exclaim' });
                }
                setToolBadge(`${name}: ${String(res.status || 'ok')}`);
                replyTool(res, res.ok === false);
                onRefresh();
              } catch (toolErr) {
                setToolBadge(`${name}: error`);
                replyTool({ ok: false, error: String(toolErr) }, true);
              }
            }
          } catch {
            // Ignore non-JSON frames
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
          throw new Error(`WebRTC SDP failed (${sdpRes.status}): ${await sdpRes.text()}`);
        }
        const { answer_sdp } = (await sdpRes.json()) as { answer_sdp: string };
        await pc.setRemoteDescription({ type: 'answer', sdp: answer_sdp });

        setStatus('LIVE');
        onRefresh();
        appendLine(
          'System',
          micModeRef.current === 'hold'
            ? 'Tersambung! Tahan badan PiNiance (atau Space) saat bicara, lepas untuk kirim.'
            : 'Tersambung dalam mode Hands-Free Live!',
        );
      } catch (err) {
        cleanup();
        setStatus('ERROR');
        const message = err instanceof Error ? err.message : String(err);
        setErrorMsg(message);
        appendLine('System', `Gagal sambung: ${message}`);
      }
    },
    [activeItem?.id, appendLine, cleanup, onRefresh, sendToolResult, setMicEnabled, voiceName],
  );

  const handleBodyHoldStart = useCallback(() => {
    if (micMode !== 'hold') return;
    playHoldStart();
    setIsHolding(true);
    setLiveExpr(null);
    setToolBadge('mic: UNMUTED (Hold-to-Talk)');
    if (statusRef.current !== 'LIVE') {
      void startSession(true);
    } else {
      setMicEnabled(true);
    }
  }, [micMode, setMicEnabled, startSession]);

  const handleBodyHoldEnd = useCallback(() => {
    if (!isHolding) return;
    setIsHolding(false);
    if (micMode === 'hold') {
      setMicEnabled(false);
      setToolBadge('processing / suspended (0 token)');
    }
  }, [isHolding, micMode, setMicEnabled]);

  useEffect(() => {
    if (micMode !== 'hold') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
      e.preventDefault();
      handleBodyHoldStart();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      handleBodyHoldEnd();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [micMode, handleBodyHoldStart, handleBodyHoldEnd]);

  const resolvePendingConfirm = useCallback(
    async (approve: boolean) => {
      const pending = pendingConfirmRef.current;
      if (!pending) return;
      setPendingConfirm(null);
      if (!approve) {
        appendLine('System', `Dibatalkan: ${pending.label}`);
        setLiveExpr({ expression: 'neutral', pose: 'idle', fx: 'none' });
        return;
      }
      try {
        await brainApi.executeLiveTool(pending.toolName, { ...pending.args, confirmed: true });
        appendLine('System', `Dikonfirmasi & dieksekusi: ${pending.label}`);
        setLiveExpr({ expression: 'wink', pose: 'okSign', fx: 'ok' });
        onRefresh();
      } catch (err) {
        appendLine('System', `Gagal eksekusi: ${String(err)}`);
      }
    },
    [appendLine, onRefresh],
  );

  const ctxLimit = liveQuota?.context_limit || 131072;
  const dailyLimit = liveQuota?.daily_limit || 20;
  const sessionsToday = liveQuota?.sessions_today ?? 0;
  const ctxPct = Math.min(100, Math.round((usage.inputTokens / ctxLimit) * 100));
  const rpdPct = Math.min(100, Math.round((sessionsToday / dailyLimit) * 100));
  const isLowQuota = ctxPct >= 75 || sessionsToday >= Math.ceil(dailyLimit * 0.8) || Boolean(quotaErrorBanner);

  useEffect(() => {
    if (sessionsToday >= Math.ceil(dailyLimit * 0.8) && !quotaWarnedRef.current) {
      setQuotaWarned(true);
      playNotificationChime();
    }
  }, [sessionsToday, dailyLimit]);

  const micLive = status === 'LIVE' && (micMode === 'handsfree' || isHolding);
  const auraActive = micLive || speaking || isHolding;
  const avatarMood: AvatarMood =
    speaking
      ? 'speaking'
      : micLive || isHolding
        ? 'listening'
        : status === 'CONNECTING'
          ? 'thinking'
          : activeItem?.status === 'ESCALATED_CALL'
            ? 'pecut'
            : 'idle';

  const latestSpoken = [...transcript].reverse().find((t) => t.speaker === 'PiNiance')?.text;

  return {
    audioRef,
    status,
    micMode,
    setMicMode,
    isHolding,
    speaking,
    micLive,
    auraActive,
    avatarMood,
    liveExpr,
    toolBadge,
    errorMsg,
    pendingConfirm,
    usage,
    quotaErrorBanner,
    transcript,
    latestSpoken,
    ctxLimit,
    dailyLimit,
    sessionsToday,
    ctxPct,
    rpdPct,
    isLowQuota,
    startSession,
    cleanup,
    handleBodyHoldStart,
    handleBodyHoldEnd,
    resolvePendingConfirm,
  };
}
