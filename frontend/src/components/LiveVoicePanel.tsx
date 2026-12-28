import { useEffect, useRef, useState } from 'react';
import { brainApi } from '../lib/api';
import type { AvatarMood, TrackedItem } from '../types';
import { RadenianceAvatar } from './RadenianceAvatar';

interface Props {
  activeItem?: TrackedItem;
  onRefresh: () => void;
}

interface TranscriptEntry {
  speaker: 'PiNiance' | 'Mandor' | 'SYSTEM';
  text: string;
}

export function LiveVoicePanel({ activeItem, onRefresh }: Props) {
  const [status, setStatus] = useState<'IDLE' | 'CONNECTING' | 'LIVE' | 'ERROR'>('IDLE');
  const [errorMsg, setErrorMsg] = useState('');
  const [mutedMic, setMutedMic] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([
    {
      speaker: 'SYSTEM',
      text: 'Zero-cost browser WebRTC voice powered by gemini-live-1 (v1beta ephemeral auth_tokens). Click Start Call to talk live.',
    },
  ]);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const appendLine = (speaker: TranscriptEntry['speaker'], text: string) => {
    setTranscript((prev) => [...prev.slice(-14), { speaker, text }]);
  };

  const cleanup = () => {
    dcRef.current?.close();
    dcRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setSpeaking(false);
    setStatus('IDLE');
  };

  useEffect(() => cleanup, []);

  const startLiveCall = async () => {
    setErrorMsg('');
    setStatus('CONNECTING');
    appendLine('SYSTEM', 'Minting ephemeral Gemini Live auth_token from PiNiance Brain...');

    try {
      const creds = await brainApi.createLiveSession(activeItem?.id, 'pwa_webrtc_voice');
      appendLine('SYSTEM', `Interaction ${creds.interaction_id.slice(0, 12)}... ready (${creds.model} / ${creds.voice}). Requesting mic...`);

      const mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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
            appendLine('SYSTEM', `TOOL_CALL -> ${name}(${JSON.stringify(args)})`);
            try {
              const res = await brainApi.executeLiveTool(name, args);
              dc.send(
                JSON.stringify({
                  event_type: 'function_result',
                  call_id: callId,
                  name,
                  is_error: false,
                  result: res,
                }),
              );
              onRefresh();
            } catch (toolErr) {
              dc.send(
                JSON.stringify({
                  event_type: 'function_result',
                  call_id: callId,
                  name,
                  is_error: true,
                  result: { error: String(toolErr) },
                }),
              );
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
        const txt = await sdpRes.text();
        throw new Error(`WebRTC SDP exchange failed (${sdpRes.status}): ${txt}`);
      }
      const { answer_sdp } = (await sdpRes.json()) as { answer_sdp: string };
      await pc.setRemoteDescription({ type: 'answer', sdp: answer_sdp });

      setStatus('LIVE');
      appendLine('SYSTEM', 'Connected via WebRTC (Rp0 phone credit). Start talking!');
    } catch (err) {
      cleanup();
      setStatus('ERROR');
      const message = err instanceof Error ? err.message : String(err);
      setErrorMsg(message);
      appendLine('SYSTEM', `Error: ${message}`);
    }
  };

  const toggleMic = () => {
    const next = !mutedMic;
    setMutedMic(next);
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
  };

  const avatarMood: AvatarMood =
    status === 'LIVE'
      ? speaking
        ? 'speaking'
        : 'listening'
      : status === 'CONNECTING'
        ? 'thinking'
        : activeItem?.status === 'ESCALATED_CALL'
          ? 'pecut'
          : 'idle';

  return (
    <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
      <audio ref={audioRef} autoPlay playsInline className="hidden" />

      <div className="md:col-span-5 border border-[var(--border)] bg-[var(--surface)] flex flex-col">
        <div className="px-3 py-2 border-b border-[var(--border)] flex items-center justify-between text-xs mono">
          <span className="text-[var(--accent)] font-semibold">WEBRTC LIVE VOICE</span>
          <span className="text-[var(--ok)]">Rp0 PULSA</span>
        </div>
        <div className="p-3 flex-1 flex items-center justify-center">
          <RadenianceAvatar mood={avatarMood} speaking={speaking} />
        </div>
        <div className="p-3 border-t border-[var(--border)] flex flex-wrap gap-2">
          {status !== 'LIVE' ? (
            <button
              type="button"
              onClick={startLiveCall}
              disabled={status === 'CONNECTING'}
              className="flex-1 px-3 py-2 text-xs mono bg-[var(--accent)] text-white cursor-pointer disabled:opacity-50"
            >
              {status === 'CONNECTING' ? 'CONNECTING...' : 'START LIVE VOICE'}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={toggleMic}
                className="flex-1 px-3 py-2 text-xs mono border border-[var(--border)] bg-[var(--bg)] cursor-pointer"
              >
                {mutedMic ? 'UNMUTE MIC' : 'MUTE MIC'}
              </button>
              <button
                type="button"
                onClick={cleanup}
                className="flex-1 px-3 py-2 text-xs mono border border-[var(--err)] text-[var(--err)] cursor-pointer"
              >
                HANG UP
              </button>
            </>
          )}
        </div>
      </div>

      <div className="md:col-span-7 border border-[var(--border)] bg-[var(--surface)] flex flex-col">
        <div className="px-3 py-2 border-b border-[var(--border)] flex items-center justify-between text-xs mono">
          <span className="text-[var(--muted)]">
            CONTEXT: {activeItem ? activeItem.title : 'GENERAL ASSISTANT'}
          </span>
          <span className="text-[var(--muted)]">STATE: {status}</span>
        </div>
        {errorMsg && (
          <div className="px-3 py-2 border-b border-[var(--err)] text-xs mono text-[var(--err)]">
            {errorMsg}
          </div>
        )}
        <div className="p-3 flex-1 space-y-2 text-xs sm:text-sm overflow-y-auto max-h-[340px]">
          {transcript.map((entry, idx) => (
            <div key={idx} className="leading-relaxed">
              <span
                className={`mono text-xs font-semibold mr-2 ${
                  entry.speaker === 'PiNiance'
                    ? 'text-[var(--accent)]'
                    : entry.speaker === 'SYSTEM'
                      ? 'text-[var(--ok)]'
                      : 'text-[var(--muted)]'
                }`}
              >
                {entry.speaker}:
              </span>
              <span>{entry.text}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
