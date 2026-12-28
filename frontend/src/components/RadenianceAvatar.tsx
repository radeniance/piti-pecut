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
  framing = 'full',
  width = 300,
  height = 280,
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
          const border = getComputedStyle(document.documentElement)
            .getPropertyValue('--border')
            .trim() || '#222629';

          ctx.clearRect(0, 0, canvas.width, canvas.height);

          // Technical Monolith subtle CAD reference grid
          ctx.save();
          ctx.strokeStyle = border;
          ctx.lineWidth = 1;
          ctx.globalAlpha = 0.4;
          for (let gx = 24; gx < canvas.width; gx += 24) {
            ctx.beginPath();
            ctx.moveTo(gx, 0);
            ctx.lineTo(gx, canvas.height);
            ctx.stroke();
          }
          for (let gy = 24; gy < canvas.height; gy += 24) {
            ctx.beginPath();
            ctx.moveTo(0, gy);
            ctx.lineTo(canvas.width, gy);
            ctx.stroke();
          }
          ctx.restore();

          if (window.RadenianceRig) {
            const preset = MOOD_PRESETS[moodRef.current];
            const isTalking = speakingRef.current || moodRef.current === 'speaking';
            window.RadenianceRig.draw(ctx, {
              x: canvas.width / 2,
              y: framing === 'bust' ? canvas.height - 4 : canvas.height - 16,
              scale: framing === 'bust' ? 0.65 : 0.74,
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
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      className="w-full max-w-[300px] h-auto block mx-auto"
    />
  );
}
