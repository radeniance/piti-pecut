import { useCallback, useEffect, useRef, useState } from 'react';
import { brainApi } from '../lib/api';
import type { AvatarMood, TrackedItem } from '../types';
import { RadenianceAvatar } from './RadenianceAvatar';

interface Props {
  activeItem?: TrackedItem;
  onRefresh: () => void;
}

interface TranscriptEntry {
  speaker: 'PiNiance' | 'Mandor' | 'System';
  text: string;
}

interface PendingConfirmTask {
  callId: string;
  task: string;
}

type MicMode = 'hold' | 'handsfree';

export function LiveVoicePanel({ activeItem, onRefresh }: Props) {
  const [status, setStatus] = useState<'IDLE' | 'CONNECTING' | 'LIVE' | 'ERROR'>('IDLE');
  const [micMode, setMicMode] = useState<MicMode>('hold');
  const [isHolding, setIsHolding] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [pendingTask, setPendingTask] = useState<PendingConfirmTask | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([
    {
      speaker: 'System',
      text: 'Audio-only persistent gemini-live-1 session (auto-suspend saat diam, 0 token terbuang, tanpa lihat layar). Tugas berat laptop otomatis didelegasikan ke Antigravity.',
    },
  ]);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const micModeRef = useRef<MicMode>(micMode);
  micModeRef.current = micMode;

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
    setPendingTask(null);
    setStatus('IDLE');
  }, []);

  useEffect(() => cleanup, [cleanup]);

  // Sync mic track state whenever switching Hold-to-Talk vs Hands-Free
  useEffect(() => {
    if (status !== 'LIVE') return;
    setMicEnabled(micMode === 'handsfree' ? true : isHolding);
  }, [micMode, isHolding, status, setMicEnabled]);

  // Spacebar Hold-to-Talk shortcut when Live session is open in Hold mode
  useEffect(() => {
    if (status !== 'LIVE' || micMode !== 'hold') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      setIsHolding(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      setIsHolding(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [status, micMode]);

  const sendToolResult = (callId: string, name: string, result: Record<string, unknown>, isError = false) => {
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

  const startSession = async () => {
    setErrorMsg('');
    setStatus('CONNECTING');
    appendLine('System', 'Membuka sesi persistent gemini-live-1 via WebRTC...');

    try {
      const creds = await brainApi.createLiveSession(activeItem?.id, 'pwa_webrtc_voice');
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      // Default muted in Hold-to-Talk so idle burns 0 audio tokens!
      mediaStream.getAudioTracks().forEach((t) => {
        t.enabled = micModeRef.current === 'handsfree';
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
          if (et === 'output.audio.start') setSpeaking(true);
          if (et === 'output.audio.stop' || et === 'output.interrupted') setSpeaking(false);
          if (et === 'output.transcript.stop' && typeof msg.text === 'string') {
            appendLine(msg.source === 'user' ? 'Mandor' : 'PiNiance', msg.text);
          }
          if (et === 'function_call') {
            const name = String(msg.name || '');
            const callId = String(msg.call_id || '');
            const args = (msg.arguments as Record<string, unknown>) || {};
            appendLine('System', `Tool -> ${name}(${JSON.stringify(args)})`);
            try {
              const res = await brainApi.executeLiveTool(name, args);
              if (name === 'delegate_to_antigravity' && res.status === 'confirmation_required') {
                setPendingTask({ callId, task: String(res.task || args.task || '') });
                sendToolResult(callId, name, res, false);
              } else {
                sendToolResult(callId, name, res, false);
              }
              onRefresh();
            } catch (toolErr) {
              sendToolResult(callId, name, { error: String(toolErr) }, true);
            }
          }
        } catch {
          // Ignore non-JSON frames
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
        throw new Error(`WebRTC SDP failed (${sdpRes.status}): ${await sdpRes.text()}`);
      }
      const { answer_sdp } = (await sdpRes.json()) as { answer_sdp: string };
      await pc.setRemoteDescription({ type: 'answer', sdp: answer_sdp });

      setStatus('LIVE');
      appendLine(
        'System',
        micModeRef.current === 'hold'
          ? 'Tersambung! Tahan tombol Talk (atau Space) saat ngomong, lepas untuk kirim.'
          : 'Tersambung dalam mode Hands-Free Live. Langsung ngobrol aja!',
      );
    } catch (err) {
      cleanup();
      setStatus('ERROR');
      const message = err instanceof Error ? err.message : String(err);
      setErrorMsg(message);
      appendLine('System', `Gagal sambung: ${message}`);
    }
  };

  const confirmDelegatedTask = async (approve: boolean) => {
    if (!pendingTask) return;
    const task = pendingTask.task;
    setPendingTask(null);
    if (!approve) {
      appendLine('System', `Aksi dibatalkan: "${task}"`);
      return;
    }
    try {
      await brainApi.executeLiveTool('delegate_to_antigravity', { task, confirmed: true });
      appendLine('System', `Dikonfirmasi & dikirim ke Antigravity: "${task}"`);
      onRefresh();
    } catch (err) {
      appendLine('System', `Gagal delegasi: ${String(err)}`);
    }
  };

  const micLive = status === 'LIVE' && (micMode === 'handsfree' || isHolding);
  const auraActive = micLive || speaking;
  const avatarMood: AvatarMood =
    speaking
      ? 'speaking'
      : micLive
        ? 'listening'
        : status === 'CONNECTING'
          ? 'thinking'
          : activeItem?.status === 'ESCALATED_CALL'
            ? 'pecut'
            : 'idle';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      {/* Avatar & Voice Controls Card */}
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
                  ? 'Listening...'
                  : speaking
                    ? 'PiNiance Speaking'
                    : 'Session Suspended (0 token)'
                : 'Audio-Only WebRTC'}
            </span>
          </div>

          {/* Dual-Mode Toggle Pill */}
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
              onClick={() => setMicMode('handsfree')}
              className={`px-3 py-1 rounded-full transition-colors cursor-pointer ${
                micMode === 'handsfree'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-medium shadow-xs'
                  : 'text-[var(--muted)]'
              }`}
            >
              Hands-Free
            </button>
          </div>
        </div>

        <RadenianceAvatar mood={avatarMood} speaking={speaking} auraActive={auraActive} />

        <div className="space-y-2.5">
          {status !== 'LIVE' ? (
            <button
              type="button"
              onClick={startSession}
              disabled={status === 'CONNECTING'}
              className="w-full py-3 rounded-full text-sm font-medium text-white bg-gradient-to-r from-[#ee6b98] to-[#3eb4d4] hover:opacity-95 transition-opacity cursor-pointer disabled:opacity-50"
            >
              {status === 'CONNECTING' ? 'Menyambungkan...' : 'Mulai Sesi Live (Rp0)'}
            </button>
          ) : (
            <div className="flex items-center gap-2.5">
              {micMode === 'hold' ? (
                <button
                  type="button"
                  onPointerDown={() => setIsHolding(true)}
                  onPointerUp={() => setIsHolding(false)}
                  onPointerLeave={() => setIsHolding(false)}
                  className={`flex-1 py-3 rounded-full text-sm font-medium transition-all select-none cursor-pointer ${
                    isHolding
                      ? 'text-white bg-gradient-to-r from-[#ee6b98] to-[#3eb4d4] scale-[0.99]'
                      : 'bg-[var(--surface-soft)] text-[var(--ink)] border border-[var(--border-strong)] hover:border-[var(--pink)]'
                  }`}
                >
                  {isHolding ? 'Lepas untuk Kirim...' : 'Tahan untuk Bicara (Space)'}
                </button>
              ) : (
                <div className="flex-1 py-3 px-4 rounded-full text-center text-xs font-medium bg-[var(--surface-soft)] text-[var(--cyan)] border border-[var(--border)]">
                  Mic Aktif Terus (Hands-Free)
                </div>
              )}
              <button
                type="button"
                onClick={cleanup}
                className="px-4 py-3 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--err)] hover:bg-[var(--surface-soft)] cursor-pointer"
              >
                Akhiri
              </button>
            </div>
          )}
          <p className="text-center text-xs text-[var(--muted)]">
            Bebas mikir &ldquo;eee...&rdquo; di mode Hold &middot; Tugas berat diteruskan ke Antigravity
          </p>
        </div>
      </div>

      {/* Transcript & Confirmation Gate */}
      <div className="lg:col-span-7 rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
          <div>
            <h2 className="text-sm font-semibold">Percakapan Live</h2>
            <p className="text-xs text-[var(--muted)]">
              Konteks: {activeItem ? activeItem.title : 'Asisten Pribadi Umum'}
            </p>
          </div>
          <span className="px-3 py-1 rounded-full text-xs mono bg-[var(--surface-soft)] text-[var(--muted)]">
            gemini-live-1
          </span>
        </div>

        {errorMsg && (
          <div className="rounded-2xl px-4 py-3 text-xs bg-[var(--surface-soft)] border border-[var(--err)] text-[var(--err)]">
            {errorMsg}
          </div>
        )}

        {pendingTask && (
          <div className="rounded-2xl p-4 bg-[var(--surface-soft)] border border-[var(--pink)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--pink)]">
              Konfirmasi Aksi Sensitif (Antigravity)
            </div>
            <p className="text-xs text-[var(--ink)]">{pendingTask.task}</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void confirmDelegatedTask(true)}
                className="px-4 py-1.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
              >
                Ya, Eksekusi
              </button>
              <button
                type="button"
                onClick={() => void confirmDelegatedTask(false)}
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
                entry.speaker === 'Mandor'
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
