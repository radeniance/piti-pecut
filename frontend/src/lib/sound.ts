// Pure Web Audio API chime synthesizer (zero external audio files).

const LS_SOUND_ENABLED = 'piniance_sound_enabled';

let sharedCtx: AudioContext | null = null;

export function isSoundEnabled(): boolean {
  const saved = localStorage.getItem(LS_SOUND_ENABLED);
  return saved === null ? true : saved === 'true';
}

export function setSoundEnabled(enabled: boolean): void {
  localStorage.setItem(LS_SOUND_ENABLED, enabled ? 'true' : 'false');
}

function playSequence(freqs: number[], duration = 0.14, volume = 0.11): void {
  if (!isSoundEnabled()) return;
  try {
    const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedCtx = sharedCtx || new AudioCtor();
    if (sharedCtx.state === 'suspended') {
      void sharedCtx.resume();
    }
    const now = sharedCtx.currentTime;
    freqs.forEach((freq, idx) => {
      if (!sharedCtx) return;
      const osc = sharedCtx.createOscillator();
      const gain = sharedCtx.createGain();
      osc.type = 'sine';
      const t0 = now + idx * 0.085;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration);
      osc.connect(gain);
      gain.connect(sharedCtx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.02);
    });
  } catch {
    // Ignore autoplay restrictions before user gesture
  }
}

export function playHoldStart(): void {
  playSequence([440], 0.08, 0.09);
}

export function playReplyReady(): void {
  playSequence([523.25, 659.25], 0.12, 0.09);
}

export function playNotificationChime(): void {
  playSequence([587.33, 880, 1174.66], 0.17, 0.13);
}
