import { useEffect, useRef } from 'react';
import type { AvatarMood } from '../types';

interface RadenianceRigAPI {
  draw: (ctx: CanvasRenderingContext2D, opts: Record<string, unknown>) => void;
}

declare global {
  interface Window {
    RadenianceRig?: RadenianceRigAPI;
  }
}

interface Props {
  mood: AvatarMood;
  speaking?: boolean;
  auraActive?: boolean;
  framing?: 'full' | 'waistUp' | 'bust';
  width?: number;
  height?: number;
}

const MOOD_PRESETS: Record<
  AvatarMood,
  { expression: string; pose: string; motion: string; fx: string }
> = {
  idle: { expression: 'neutral', pose: 'idle', motion: 'idle', fx: 'none' },
  listening: { expression: 'happy', pose: 'wave', motion: 'idle', fx: 'none' },
  thinking: { expression: 'thinking', pose: 'chinThink', motion: 'idle', fx: 'question' },
  speaking: { expression: 'happy', pose: 'present', motion: 'talk', fx: 'none' },
  pecut: { expression: 'annoyed', pose: 'holdPhone', motion: 'talk', fx: 'anger' },
  otw: { expression: 'happy', pose: 'thumbsUp', motion: 'bounce', fx: 'sparkle' },
  confirmed: { expression: 'wink', pose: 'okSign', motion: 'bounce', fx: 'ok' },
};

export function RadenianceAvatar({
  mood,
  speaking = false,
  auraActive = false,
  framing = 'full',
  width = 280,
  height = 260,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const moodRef = useRef(mood);
  const speakingRef = useRef(speaking);
  moodRef.current = mood;
  speakingRef.current = speaking;

  useEffect(() => {
    let rafId = 0;
    const render = (ms: number) => {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          if (window.RadenianceRig) {
            const preset = MOOD_PRESETS[moodRef.current];
            const isTalking = speakingRef.current || moodRef.current === 'speaking';
            window.RadenianceRig.draw(ctx, {
              x: canvas.width / 2,
              y: framing === 'bust' ? canvas.height - 4 : canvas.height - 16,
              scale: framing === 'bust' ? 0.66 : 0.72,
              t: ms / 1000,
              framing,
              expression: preset.expression,
              pose: preset.pose,
              motion: isTalking ? 'talk' : preset.motion,
              blink: 'auto',
              speaking: isTalking,
              fx: preset.fx,
              stickerBorder: false,
              shadow: framing !== 'bust',
            });
          }
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [framing]);

  return (
    <div className="relative flex items-center justify-center py-2">
      <div
        className={`pointer-events-none absolute w-48 h-48 rounded-full transition-opacity duration-500 ${
          auraActive ? 'aura-active opacity-80' : 'opacity-0'
        }`}
      />
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        className="relative z-10 w-full max-w-[260px] h-auto block mx-auto"
      />
    </div>
  );
}
