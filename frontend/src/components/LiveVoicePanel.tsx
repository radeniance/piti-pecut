import type { LiveVoiceController } from '../hooks/useLiveVoiceSession';
import type { AvatarMood, TrackedItem } from '../types';
import { RadenianceAvatar } from './RadenianceAvatar';

interface StageProps {
  voice: LiveVoiceController;
  voiceName: string;
  fallbackMood?: AvatarMood;
  variant?: 'desktop-rail' | 'mobile-hero';
  laptopOnline?: boolean;
}

export function LiveCompanionStage({
  voice,
  voiceName,
  fallbackMood = 'idle',
  variant = 'desktop-rail',
  laptopOnline = false,
}: StageProps) {
  const effectiveMood: AvatarMood = voice.status === 'IDLE' ? fallbackMood : voice.avatarMood;
  const isMobile = variant === 'mobile-hero';

  return (
    <div className={isMobile ? 'flex flex-col items-center justify-between gap-4' : 'space-y-4'}>
      {/* Stage Top Status Row */}
      <div className="w-full flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              voice.status === 'LIVE'
                ? voice.micLive
                  ? 'bg-[var(--pink)]'
                  : 'bg-[var(--cyan)]'
                : 'bg-[var(--muted)]'
            }`}
          />
          <span className="text-xs font-medium text-[var(--muted)] truncate">
            {voice.status === 'LIVE'
              ? voice.micLive
                ? 'Mendengarkan, Bos...'
                : voice.speaking
                  ? `PiNiance (${voiceName || 'Puck'})`
                  : 'Standby (0 token)'
              : `PiNiance · ${voiceName || 'Puck'}`}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!isMobile && (
            <span
              className={`px-2.5 py-0.5 rounded-full text-[11px] mono border border-[var(--border)] bg-[var(--surface-soft)] ${
                laptopOnline ? 'text-[var(--ok)]' : 'text-[var(--muted)]'
              }`}
            >
              {laptopOnline ? 'Laptop ON' : 'Standby'}
            </span>
          )}
          <div className="inline-flex rounded-full p-0.5 bg-[var(--surface-soft)] border border-[var(--border)] text-xs">
            <button
              type="button"
              onClick={() => voice.setMicMode('hold')}
              className={`px-2.5 py-1 rounded-full transition-colors cursor-pointer ${
                voice.micMode === 'hold'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-medium shadow-xs'
                  : 'text-[var(--muted)]'
              }`}
            >
              Hold
            </button>
            <button
              type="button"
              onClick={() => {
                voice.setMicMode('handsfree');
                if (voice.status !== 'LIVE') void voice.startSession(true);
              }}
              className={`px-2.5 py-1 rounded-full transition-colors cursor-pointer ${
                voice.micMode === 'handsfree'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-medium shadow-xs'
                  : 'text-[var(--muted)]'
              }`}
            >
              Live
            </button>
          </div>
        </div>
      </div>

      {/* Speech Bubble (Mobile always shows compact friendly bubble; Desktop shows when PiNiance speaks) */}
      {(isMobile || voice.latestSpoken) && (
        <div className="w-full space-y-1.5">
          <div className="rounded-2xl px-4 py-2.5 text-xs text-center bg-[var(--surface-soft)] border border-[var(--border)] leading-relaxed">
            &ldquo;
            {voice.latestSpoken ||
              'Siap Bos! Tahan badanku kalau mau cek jadwal, ngobrol, atau nyuruh laptop di rumah.'}
            &rdquo;
          </div>
          {isMobile && (
            <div className="flex items-center justify-between px-1 text-[11px] mono text-[var(--muted)]">
              <span>Konteks: {voice.ctxPct}%</span>
              <span className="text-[var(--cyan)]">Auto-Suspend 0 Token</span>
            </div>
          )}
        </div>
      )}

      {/* THE BODY ITSELF IS THE HOLD-TO-TALK BUTTON */}
      <RadenianceAvatar
        mood={effectiveMood}
        speaking={voice.speaking}
        auraActive={voice.auraActive || effectiveMood === 'pecut' || effectiveMood === 'otw'}
        holding={voice.isHolding}
        override={voice.isHolding ? null : voice.liveExpr}
        width={isMobile ? 250 : 230}
        height={isMobile ? 245 : 220}
        interactiveHold={voice.micMode === 'hold'}
        onHoldStart={voice.handleBodyHoldStart}
        onHoldEnd={voice.handleBodyHoldEnd}
      />

      {/* Hold Cue + Tool Badge + Session Action */}
      <div className="w-full space-y-2.5 text-center">
        <div
          className={`inline-flex px-4 py-1.5 rounded-full text-xs font-medium transition-colors ${
            voice.isHolding
              ? 'bg-[var(--pink)] text-white'
              : 'bg-[var(--surface-soft)] border border-[var(--border)] text-[var(--muted)]'
          }`}
        >
          {voice.micMode === 'hold'
            ? voice.isHolding
              ? 'Lepas untuk kirim ke PiNiance...'
              : isMobile
                ? 'Tahan Badan PiNiance untuk Bicara'
                : 'Tahan PiNiance (atau Space) untuk bicara'
            : voice.status === 'LIVE'
              ? 'Mode Hands-Free Live Aktif'
              : 'Menyambungkan Hands-Free...'}
        </div>

        <div className="text-[11px] mono text-[var(--cyan)] truncate px-2">{voice.toolBadge}</div>

        <div className="flex items-center justify-center gap-2 pt-0.5">
          {voice.status !== 'LIVE' ? (
            <button
              type="button"
              onClick={() => void voice.startSession(voice.micMode === 'handsfree')}
              disabled={voice.status === 'CONNECTING'}
              className="px-5 py-2 rounded-full text-xs font-medium text-white bg-[var(--pink)] hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50"
            >
              {voice.status === 'CONNECTING' ? 'Menyambungkan...' : 'Siapkan Sesi Live (Rp0)'}
            </button>
          ) : (
            <button
              type="button"
              onClick={voice.cleanup}
              className="px-4 py-1.5 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--err)] hover:bg-[var(--surface-soft)] cursor-pointer"
            >
              Akhiri Sesi
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

interface TelemetryProps {
  voice: LiveVoiceController;
}

export function LiveQuotaTelemetryCard({ voice }: TelemetryProps) {
  return (
    <div
      className={`rounded-3xl border p-4 sm:p-5 transition-colors space-y-3 ${
        voice.isLowQuota
          ? 'border-[var(--pink)] bg-[#ee6b98]/10'
          : 'border-[var(--border)] bg-[var(--surface)]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-[var(--ink)]">
          Live Token &amp; Kuota Free Tier (gemini-live-1)
        </span>
        <span className="mono text-[11px] text-[var(--muted)]">
          In {voice.usage.inputTokens.toLocaleString()} · Out {voice.usage.outputTokens.toLocaleString()} · Think{' '}
          {voice.usage.thoughtTokens.toLocaleString()}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-[var(--muted)]">Konteks Sesi</span>
            <span className={`mono font-medium ${voice.ctxPct >= 75 ? 'text-[var(--pink)]' : 'text-[var(--cyan)]'}`}>
              {voice.usage.inputTokens.toLocaleString()} / {voice.ctxLimit.toLocaleString()} ({voice.ctxPct}%)
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[var(--surface-soft)] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                voice.ctxPct >= 75 ? 'bg-[var(--pink)]' : 'bg-[var(--cyan)]'
              }`}
              style={{ width: `${voice.ctxPct}%` }}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-[var(--muted)]">Sesi Hari Ini (RPD)</span>
            <span
              className={`mono font-medium ${
                voice.sessionsToday >= Math.ceil(voice.dailyLimit * 0.8) ? 'text-[var(--pink)]' : 'text-[var(--ok)]'
              }`}
            >
              {voice.sessionsToday} / {voice.dailyLimit} sesi ({voice.rpdPct}%)
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[var(--surface-soft)] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                voice.sessionsToday >= Math.ceil(voice.dailyLimit * 0.8) ? 'bg-[var(--pink)]' : 'bg-[var(--ok)]'
              }`}
              style={{ width: `${voice.rpdPct}%` }}
            />
          </div>
        </div>
      </div>

      {voice.isLowQuota && (
        <div className="rounded-2xl px-3.5 py-2 text-xs font-medium bg-[var(--pink)]/15 border border-[var(--pink)]/50 text-[var(--pink)]">
          {voice.quotaErrorBanner ||
            `Whop whop! ${
              voice.ctxPct >= 75
                ? `Konteks sesi udah ${voice.ctxPct}%`
                : `Jatah sesi harian udah ${voice.sessionsToday}/${voice.dailyLimit} RPD`
            } nih, Bos! Hemat sisa kuota atau akhiri sesi kalau sudah kelar.`}
        </div>
      )}
    </div>
  );
}

interface TranscriptProps {
  voice: LiveVoiceController;
  activeItem?: TrackedItem;
  voiceName: string;
}

export function LiveTranscriptPanel({ voice, activeItem, voiceName }: TranscriptProps) {
  return (
    <div className="rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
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

      {voice.errorMsg && (
        <div className="rounded-2xl px-4 py-3 text-xs bg-[var(--surface-soft)] border border-[var(--err)] text-[var(--err)]">
          {voice.errorMsg}
        </div>
      )}

      {voice.pendingConfirm && (
        <div className="rounded-2xl p-4 bg-[var(--surface-soft)] border border-[var(--pink)] space-y-2.5">
          <div className="text-xs font-semibold text-[var(--pink)]">
            Konfirmasi Aksi Sensitif ({voice.pendingConfirm.toolName})
          </div>
          <p className="text-xs text-[var(--ink)]">{voice.pendingConfirm.label}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void voice.resolvePendingConfirm(true)}
              className="px-4 py-1.5 rounded-full text-xs font-medium bg-[var(--pink)] text-white cursor-pointer"
            >
              Ya, Eksekusi
            </button>
            <button
              type="button"
              onClick={() => void voice.resolvePendingConfirm(false)}
              className="px-4 py-1.5 rounded-full text-xs font-medium border border-[var(--border-strong)] text-[var(--muted)] cursor-pointer"
            >
              Batal
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 space-y-3 overflow-y-auto max-h-[420px] pr-1">
        {voice.transcript.map((entry, idx) => (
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
  );
}
