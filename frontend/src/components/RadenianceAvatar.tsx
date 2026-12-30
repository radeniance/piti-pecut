import { useEffect, useRef } from 'react';
import type { AvatarExpressionOverride, AvatarMood } from '../types';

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
  holding?: boolean;
  override?: AvatarExpressionOverride | null;
  framing?: 'full' | 'waistUp' | 'bust';
  width?: number;
  height?: number;
  interactiveHold?: boolean;
  onHoldStart?: () => void;
  onHoldEnd?: () => void;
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
  holding = false,
  override = null,
  framing = 'full',
  width = 270,
  height = 260,
  interactiveHold = false,
  onHoldStart,
  onHoldEnd,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const moodRef = useRef(mood);
  const speakingRef = useRef(speaking);
  const overrideRef = useRef(override);
  moodRef.current = mood;
  speakingRef.current = speaking;
  overrideRef.current = override;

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
            const ov = overrideRef.current;
            const isTalking = speakingRef.current || moodRef.current === 'speaking';
            window.RadenianceRig.draw(ctx, {
              x: canvas.width / 2,
              y: framing === 'bust' ? canvas.height - 4 : canvas.height - 16,
              scale: framing === 'bust' ? 0.66 : 0.72,
              t: ms / 1000,
              framing,
              expression: ov?.expression || preset.expression,
              pose: ov?.pose || preset.pose,
              motion: isTalking ? 'talk' : preset.motion,
              blink: 'auto',
              speaking: isTalking,
              fx: ov?.fx || preset.fx,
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
    <div
      role={interactiveHold ? 'button' : undefined}
      tabIndex={interactiveHold ? 0 : undefined}
      aria-label={interactiveHold ? 'Tahan badan PiNiance untuk bicara' : undefined}
      onPointerDown={
        interactiveHold
          ? (e) => {
              e.preventDefault();
              onHoldStart?.();
            }
          : undefined
      }
      onPointerUp={interactiveHold ? () => onHoldEnd?.() : undefined}
      onPointerLeave={interactiveHold ? () => onHoldEnd?.() : undefined}
      onPointerCancel={interactiveHold ? () => onHoldEnd?.() : undefined}
      className={`relative flex items-center justify-center py-2 select-none transition-transform duration-150 ${
        interactiveHold ? 'cursor-pointer touch-none' : ''
      } ${holding ? 'scale-[0.93]' : 'scale-100'}`}
    >
      {/* Circular breathing aura active only when listening / speaking */}
      <div
        className={`pointer-events-none absolute w-52 h-52 rounded-full transition-opacity duration-300 ${
          auraActive ? 'aura-active opacity-90' : 'opacity-0'
        }`}
      />
      {/* Tactile cushion ring behind body when Hold-to-Talk is enabled */}
      {interactiveHold && (
        <div
          className={`pointer-events-none absolute w-56 h-56 rounded-full border-2 transition-colors duration-200 bg-[var(--surface-soft)]/70 ${
            holding
              ? 'border-[var(--pink)]'
              : auraActive
                ? 'border-[var(--cyan)]'
                : 'border-[var(--border)]'
          }`}
        />
      )}
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        className="relative z-10 w-full max-w-[250px] h-auto block mx-auto pointer-events-none"
      />
    </div>
  );
}
