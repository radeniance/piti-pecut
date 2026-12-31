import { useCallback, useEffect, useRef, useState } from 'react';
import { brainApi } from '../lib/api';
import { playHoldStart, playNotificationChime, playReplyReady } from '../lib/sound';
import type { AvatarExpressionOverride, AvatarMood, LiveQuotaInfo, TrackedItem } from '../types';
import { RadenianceAvatar } from './RadenianceAvatar';

interface Props {
  activeItem?: TrackedItem;
  voiceName: string;
  liveQuota?: LiveQuotaInfo;
  onRefresh: () => void;
}

interface SessionUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

interface TranscriptEntry {
  speaker: 'PiNiance' | 'Bos' | 'System';
  text: string;
}

interface PendingConfirmAction {
  toolName: 'delegate_to_antigravity' | 'power_action';
  label: string;
  args: Record<string, unknown>;
}

type MicMode = 'hold' | 'handsfree';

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

export function LiveVoicePanel({ activeItem, voiceName, liveQuota, onRefresh }: Props) {
  const [status, setStatus] = useState<'IDLE' | 'CONNECTING' | 'LIVE' | 'ERROR'>('IDLE');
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
      text: 'Audio-only persistent gemini-live-1 (auto-suspend 0 token saat diam). Tahan badan PiNiance di kiri untuk mulai ngobrol, Bos!',
    },
  ]);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const micModeRef = useRef<MicMode>(micMode);
  const statusRef = useRef(status);
  const pendingConfirmRef = useRef<PendingConfirmAction | null>(pendingConfirm);
  const quotaWarnedRef = useRef(quotaWarned);
  const transcriptsRef = useRef<Map<string, { source: string; text: string }>>(new Map());
  micModeRef.current = micMode;
  statusRef.current = status;
  pendingConfirmRef.current = pendingConfirm;
  quotaWarnedRef.current = quotaWarned;

  const appendLine = useCallback((speaker: TranscriptEntry['speaker'], text: string) => {
    setTranscript((prev) => [...prev.slice(-16), { speaker, text }]);
  }, []);

  const setMicEnabled = useCallback((enabled: boolean) => {
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }, []);

  const cleanup = useCallback(() => {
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

  const sendToolResult = (
    callId: string,
    name: string,
    result: Record<string, unknown>,
    isError = false,
  ) => {
    dcRef.current?.send(
      JSON.stringify({
        event_type: 'function_result',
        call_id: callId,
        name,
        is_error: isError,
        result,
      }),
    );
  };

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
                const ctxLimit = liveQuota?.context_limit || 131072;
                if (!quotaWarnedRef.current && nextIn >= ctxLimit * 0.75) {
                  setQuotaWarned(true);
                  playNotificationChime();
                  setLiveExpr({ expression: 'worried', pose: 'shrug', fx: 'sweat' });
                  appendLine(
                    'System',
                    `Whop whop! Konteks sesi udah ${Math.round((nextIn / ctxLimit) * 100)}% (${nextIn.toLocaleString()} / ${ctxLimit.toLocaleString()} token), Bos!`,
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

              // Live Avatar Expression tool runs locally in browser with 0ms latency!
              if (name === 'set_avatar_expression') {
                const expr = typeof args.expression === 'string' ? args.expression : 'neutral';
                const pose = typeof args.pose === 'string' ? args.pose : undefined;
                const fx = typeof args.fx === 'string' ? args.fx : 'none';
                setLiveExpr({ expression: expr, pose, fx });
                setToolBadge(`expression: ${expr}${pose ? ` · pose: ${pose}` : ''}`);
                replyTool({ ok: true, expression: expr });
                return;
              }

              // Voice confirmation gate for pending sensitive actions in PWA too!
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
    [activeItem?.id, appendLine, cleanup, onRefresh, setMicEnabled, voiceName],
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

  // Desktop keyboard Spacebar Hold-to-Talk shortcut
  useEffect(() => {
    if (micMode !== 'hold') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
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

  const resolvePendingConfirm = async (approve: boolean) => {
    if (!pendingConfirm) return;
    const { toolName, label, args } = pendingConfirm;
    setPendingConfirm(null);
    if (!approve) {
      appendLine('System', `Dibatalkan: ${label}`);
      setLiveExpr({ expression: 'neutral', pose: 'idle', fx: 'none' });
      return;
    }
    try {
      await brainApi.executeLiveTool(toolName, { ...args, confirmed: true });
      appendLine('System', `Dikonfirmasi & dieksekusi: ${label}`);
      setLiveExpr({ expression: 'wink', pose: 'okSign', fx: 'ok' });
      onRefresh();
    } catch (err) {
      appendLine('System', `Gagal eksekusi: ${String(err)}`);
    }
  };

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

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {/* Mobile-First Body-as-Hold-to-Talk Character Stage */}
      <div className="lg:col-span-5 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col justify-between gap-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                status === 'LIVE'
                  ? micLive
                    ? 'bg-[var(--pink)]'
                    : 'bg-[var(--cyan)]'
                  : 'bg-[var(--muted)]'
              }`}
            />
            <span className="text-xs font-medium text-[var(--muted)]">
              {status === 'LIVE'
                ? micLive
                  ? 'Mendengarkan, Bos...'
                  : speaking
                    ? `PiNiance (${voiceName || 'Puck'})`
                    : 'Standby (0 token)'
                : `${voiceName || 'Puck'} · Male`}
            </span>
          </div>

          <div className="inline-flex rounded-full p-0.5 bg-[var(--surface-soft)] border border-[var(--border)] text-xs">
            <button
              type="button"
              onClick={() => setMicMode('hold')}
              className={`px-3 py-1 rounded-full transition-colors cursor-pointer ${
                micMode === 'hold'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-medium shadow-xs'
                  : 'text-[var(--muted)]'
              }`}
            >
              Hold
            </button>
            <button
              type="button"
              onClick={() => {
                setMicMode('handsfree');
                if (status !== 'LIVE') void startSession(true);
              }}
              className={`px-3 py-1 rounded-full transition-colors cursor-pointer ${
                micMode === 'handsfree'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-medium shadow-xs'
                  : 'text-[var(--muted)]'
              }`}
            >
              Live
            </button>
          </div>
        </div>

        {/* Mobile Speech Bubble Preview */}
        {latestSpoken && (
          <div className="rounded-2xl px-4 py-2.5 text-xs text-center bg-[var(--surface-soft)] border border-[var(--border)] leading-relaxed">
            &ldquo;{latestSpoken}&rdquo;
          </div>
        )}

        {/* THE BODY ITSELF IS THE HOLD-TO-TALK BUTTON */}
        <RadenianceAvatar
          mood={avatarMood}
          speaking={speaking}
          auraActive={auraActive}
          holding={isHolding}
          override={isHolding ? null : liveExpr}
          interactiveHold={micMode === 'hold'}
          onHoldStart={handleBodyHoldStart}
          onHoldEnd={handleBodyHoldEnd}
        />

        <div className="space-y-2.5 text-center">
          <div
            className={`inline-flex px-4 py-1.5 rounded-full text-xs font-medium ${
              isHolding
                ? 'bg-[var(--pink)] text-white'
                : 'bg-[var(--surface-soft)] text-[var(--muted)]'
            }`}
          >
            {micMode === 'hold'
              ? isHolding
                ? 'Lepas untuk kirim ke PiNiance...'
                : 'Tahan badan PiNiance (atau Space) untuk bicara'
              : status === 'LIVE'
                ? 'Mode Hands-Free Live Aktif'
                : 'Menyambungkan Hands-Free...'}
          </div>

          <div className="text-xs mono text-[var(--cyan)] truncate">{toolBadge}</div>

          <div className="flex items-center justify-center gap-2 pt-1">
            {status !== 'LIVE' ? (
              <button
                type="button"
                onClick={() => void startSession(micMode === 'handsfree')}
                disabled={status === 'CONNECTING'}
                className="px-5 py-2 rounded-full text-xs font-medium text-white bg-gradient-to-r from-[#ee6b98] to-[#3eb4d4] cursor-pointer disabled:opacity-50"
              >
                {status === 'CONNECTING' ? 'Menyambungkan...' : 'Siapkan Sesi Live (Rp0)'}
              </button>
            ) : (
              <button
                type="button"
                onClick={cleanup}
                className="px-4 py-1.5 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--err)] hover:bg-[var(--surface-soft)] cursor-pointer"
              >
                Akhiri Sesi
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Transcript & Sensitive Action Confirmation Gate */}
      <div className="lg:col-span-7 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
          <div>
            <h2 className="text-sm font-semibold">Percakapan Live</h2>
            <p className="text-xs text-[var(--muted)]">
              Konteks: {activeItem ? activeItem.title : 'Kontrol Laptop & Asisten Pribadi'}
            </p>
          </div>
          <span className="px-3 py-1 rounded-full text-xs mono bg-[var(--surface-soft)] text-[var(--muted)]">
            gemini-live-1 · {voiceName || 'Puck'}
          </span>
        </div>

        {/* Real-Time Live Token & Free-Tier Quota Telemetry */}
        <div
          className={`rounded-2xl p-3.5 border transition-colors space-y-2.5 ${
            isLowQuota
              ? 'border-[var(--pink)] bg-[#ee6b98]/10'
              : 'border-[var(--border)] bg-[var(--surface-soft)]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[var(--ink)]">
              Live Token &amp; Kuota Free Tier
            </span>
            <span className="mono text-[11px] text-[var(--muted)]">
              In {usage.inputTokens.toLocaleString()} · Out {usage.outputTokens.toLocaleString()} · Think{' '}
              {usage.thoughtTokens.toLocaleString()}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--muted)]">Konteks Sesi</span>
                <span className={`mono font-medium ${ctxPct >= 75 ? 'text-[var(--pink)]' : 'text-[var(--cyan)]'}`}>
                  {usage.inputTokens.toLocaleString()} / {ctxLimit.toLocaleString()} ({ctxPct}%)
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--surface)] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    ctxPct >= 75 ? 'bg-[var(--pink)]' : 'bg-gradient-to-r from-[#ee6b98] to-[#3eb4d4]'
                  }`}
                  style={{ width: `${ctxPct}%` }}
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--muted)]">Sesi Hari Ini (RPD)</span>
                <span
                  className={`mono font-medium ${
                    sessionsToday >= Math.ceil(dailyLimit * 0.8) ? 'text-[var(--pink)]' : 'text-[var(--ok)]'
                  }`}
                >
                  {sessionsToday} / {dailyLimit} sesi ({rpdPct}%)
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--surface)] overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    sessionsToday >= Math.ceil(dailyLimit * 0.8) ? 'bg-[var(--pink)]' : 'bg-[var(--ok)]'
                  }`}
                  style={{ width: `${rpdPct}%` }}
                />
              </div>
            </div>
          </div>

          {isLowQuota && (
            <div className="rounded-xl px-3 py-2 text-xs font-medium bg-[var(--pink)]/15 border border-[var(--pink)]/50 text-[var(--pink)]">
              {quotaErrorBanner ||
                `Whop whop! ${
                  ctxPct >= 75
                    ? `Konteks sesi udah ${ctxPct}%`
                    : `Jatah sesi harian udah ${sessionsToday}/${dailyLimit} RPD`
                } nih, Bos! Hemat sisa kuota atau akhiri sesi kalau sudah kelar.`}
            </div>
          )}
        </div>

        {errorMsg && (
          <div className="rounded-2xl px-4 py-3 text-xs bg-[var(--surface-soft)] border border-[var(--err)] text-[var(--err)]">
            {errorMsg}
          </div>
        )}

        {pendingConfirm && (
          <div className="rounded-2xl p-4 bg-[var(--surface-soft)] border border-[var(--pink)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--pink)]">
              Konfirmasi Aksi Sensitif ({pendingConfirm.toolName})
            </div>
            <p className="text-xs text-[var(--ink)]">{pendingConfirm.label}</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void resolvePendingConfirm(true)}
                className="px-4 py-1.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
              >
                Ya, Eksekusi
              </button>
              <button
                type="button"
                onClick={() => void resolvePendingConfirm(false)}
                className="px-4 py-1.5 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--muted)] cursor-pointer"
              >
                Batal
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 space-y-3 overflow-y-auto max-h-[360px] pr-1">
          {transcript.map((entry, idx) => (
            <div
              key={idx}
              className={`rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                entry.speaker === 'Bos'
                  ? 'bg-[var(--surface-soft)] ml-8'
                  : entry.speaker === 'PiNiance'
                    ? 'bg-[var(--surface-soft)] border border-[var(--border)] mr-8'
                    : 'text-xs text-[var(--muted)] px-2 py-1'
              }`}
            >
              {entry.speaker !== 'System' && (
                <div
                  className={`text-xs font-semibold mb-0.5 ${
                    entry.speaker === 'PiNiance' ? 'text-[var(--pink)]' : 'text-[var(--cyan)]'
                  }`}
                >
                  {entry.speaker}
                </div>
              )}
              <div>{entry.text}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
