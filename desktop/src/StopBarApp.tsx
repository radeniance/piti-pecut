import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

const isTauri = () => Boolean(window.__TAURI_INTERNALS__);

export function StopBarApp() {
  const [step, setStep] = useState(0);
  const [message, setMessage] = useState('SkyDive mengendalikan layar...');

  useEffect(() => {
    if (!isTauri()) return;
    let unsub: (() => void) | undefined;
    void listen<{ step?: number; message?: string; summary?: string }>('piniance-skydive-status', (ev) => {
      const p = ev.payload || {};
      if (typeof p.step === 'number') setStep(p.step);
      if (p.message) setMessage(p.message);
    }).then((fn) => {
      unsub = fn;
    });
    return () => unsub?.();
  }, []);

  const handleStop = () => {
    if (!isTauri()) return;
    void invoke('skydive_stop', {
      reason: 'SkyDive dihentikan dari tombol STOP di atas layar.',
    }).catch(() => undefined);
  };

  return (
    <div className="w-screen h-screen bg-transparent flex items-center justify-center p-1 select-none">
      <div className="w-full h-full rounded-[3px] border-2 border-[#ee6b98] bg-[#0e1218]/96 text-[#f2f4f7] px-3 flex items-center justify-between gap-2.5 shadow-[0_6px_24px_rgba(238,107,152,0.35)]">
        <div className="flex items-center gap-2 min-w-0 font-mono">
          <span className="w-2.5 h-2.5 rounded-full bg-[#ee6b98] animate-pulse shrink-0" />
          <div className="min-w-0">
            <div className="text-[10px] font-bold tracking-wider text-[#3eb4d4] leading-none">
              SKYDIVE {step > 0 ? `#${step}` : 'AKTIF'}
            </div>
            <div className="text-[11px] text-white truncate mt-0.5">{message}</div>
          </div>
        </div>

        <button
          type="button"
          onClick={handleStop}
          className="px-2.5 py-1 rounded-[2px] bg-[#f85149] hover:bg-[#ff6b63] text-white font-mono text-[11px] font-bold tracking-wide shrink-0 cursor-pointer transition-colors"
        >
          ■ STOP
        </button>
      </div>
    </div>
  );
}
