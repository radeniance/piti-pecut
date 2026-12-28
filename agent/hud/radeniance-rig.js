/**
 * Radeniance Procedural 2D Chibi Explainer Character Rig (v1.1)
 * Zero-dependency, browser-safe UMD/IIFE HTML5 Canvas 2D parametric rig for PiNiance Animation.
 *
 * Visual DNA (locked):
 * - Compact ~1:2.3 full-body chibi proportions (feet-anchored at (x, y), base height ~320px at scale=1)
 * - Indonesian young male student: warm tan skin (#D9A57C), expressive warm dark-brown eyes (#4A2E22)
 * - Fluffy layered medium-length male mullet extending past collar: charcoal-navy (#2B344A) with dusty-pink tint (#C96D8F)
 * - Modern bold rectangular dark-framed glasses (#232B3E)
 * - Relaxed Soft Sakura Pink pullover hoodie (#EE6B98) with crisp white sleeve stripes & drawstrings (#FFFFFF)
 * - Matte Sky Cyan utility cargo pants (#3EB4D4) with side flap pockets & pure white sneakers (#FFFFFF)
 * - Strictly zero extra accessories; bold dark navy-slate lineart (#232B3E)
 *
 * Features:
 * - 10 swappable high-readability facial expressions + deterministic auto-blink + pupil gaze (lookX, lookY)
 * - Deterministic Whisper timing.json lip-sync + speaking cadence mouth shapes
 * - Detached floating expressive hands (14 semantic poses + 8 hand shapes + custom per-hand overrides)
 * - Secondary motion (mullet back-hair lag bounce, hoodie drawstring sway, breathing, walk/bounce/popIn)
 * - Full-body, waistUp, and bust framing modes + cached offscreen white die-cut sticker outline pass
 */
(function (global) {
  'use strict';

  const PALETTE = Object.freeze({
    outline: '#232B3E',
    skin: '#D9A57C',
    skinShadow: '#C2895F',
    blush: 'rgba(238, 107, 152, 0.36)',
    hairBase: '#2B344A',
    hairDark: '#1F2638',
    hairPinkTint: '#C96D8F',
    hairPinkSoft: '#DA86A5',
    eyeIris: '#4A2E22',
    eyePupil: '#1A1416',
    sclera: '#FFFFFF',
    glassesFrame: '#232B3E',
    glassesTint: 'rgba(255, 255, 255, 0.14)',
    hoodieBase: '#EE6B98',
    hoodieLight: '#F489AE',
    hoodieShadow: '#D14F7E',
    white: '#FFFFFF',
    whiteShadow: '#E5EBF2',
    cargoBase: '#3EB4D4',
    cargoShadow: '#2695B5',
    mouthInner: '#592334',
    tongue: '#F27D99',
    phoneBody: '#2A3346',
    phoneScreen: '#64D2F4',
  });

  const EXPRESSIONS = Object.freeze([
    'neutral',
    'happy',
    'laugh',
    'deadpan',
    'thinking',
    'surprised',
    'annoyed',
    'wink',
    'excited',
    'worried',
  ]);

  const POSES = Object.freeze([
    'idle',
    'wave',
    'pointUp',
    'pointLeft',
    'pointRight',
    'thumbsUp',
    'peace',
    'okSign',
    'chinThink',
    'shrug',
    'cheer',
    'hips',
    'holdPhone',
    'present',
  ]);

  const FX_TYPES = Object.freeze([
    'none',
    'question',
    'exclaim',
    'ok',
    'sparkle',
    'anger',
    'sweat',
    'idea',
  ]);

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function easeOutBack(t) {
    const x = clamp(t, 0, 1);
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  // Helper: fill a shape, run clipped interior shading/details, then cleanly re-trace and stroke outer silhouette
  function fillClipAndStroke(ctx, tracePathFn, fillStyle, lw, clippedDetailsFn) {
    tracePathFn(ctx);
    ctx.fillStyle = fillStyle;
    ctx.fill();

    if (clippedDetailsFn) {
      ctx.save();
      tracePathFn(ctx);
      ctx.clip();
      clippedDetailsFn(ctx);
      ctx.restore();
    }

    tracePathFn(ctx);
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  // Deterministic Whisper timing.json lip-sync evaluator (returns 0..1 mouth openness)
  function sampleSpeechOpenness(timing, t, speaking) {
    if (timing && Array.isArray(timing.words) && timing.words.length > 0) {
      for (let i = 0; i < timing.words.length; i++) {
        const w = timing.words[i];
        if (t >= w.start - 0.03 && t <= w.end + 0.03) {
          const dur = Math.max(0.08, w.end - w.start);
          const local = clamp((t - w.start) / dur, 0, 1);
          const env = Math.sin(local * Math.PI);
          const syll = 0.55 + 0.45 * Math.abs(Math.sin(t * 21 + i * 1.7));
          return clamp(env * syll * 1.15, 0, 1);
        }
      }
      return 0;
    }
    if (speaking) {
      const cadence = 0.5 + 0.5 * Math.sin(t * 17.5) * Math.cos(t * 6.3 + 0.4);
      const pause = Math.sin(t * 2.4) > -0.68 ? 1 : 0.12;
      return clamp(cadence * pause, 0, 1);
    }
    return 0;
  }

  // Deterministic natural blink cycle (returns 0 = open, 1 = fully closed)
  function sampleAutoBlink(t) {
    const period = 3.35;
    const cycleIdx = Math.floor(Math.max(0, t) / period);
    const local = ((t % period) + period) % period;
    let blink = 0;
    const d1 = Math.abs(local - 2.65);
    if (d1 < 0.075) {
      blink = Math.max(blink, Math.cos((d1 / 0.075) * (Math.PI / 2)));
    }
    if (cycleIdx % 3 === 1) {
      const d2 = Math.abs(local - 2.86);
      if (d2 < 0.065) {
        blink = Math.max(blink, Math.cos((d2 / 0.065) * (Math.PI / 2)));
      }
    }
    return clamp(blink, 0, 1);
  }

  // Compute deterministic motion kinematics (breathing, bounce, walk, popIn, secondary hair lag)
  function computeMotionState(motion, t, speakingAmt, opts) {
    const walkSpeed = opts.walkSpeed ?? 7.5;
    let bodyY = 0;
    let bodyRot = 0;
    let scaleX = 1;
    let scaleY = 1;
    let headBob = 0;
    let headTilt = opts.headTilt ?? 0;
    let hairLagY = 0;
    let hairLagRot = 0;
    let stringSway = 0;
    let leftFootY = 0;
    let rightFootY = 0;
    let leftFootRot = 0;
    let rightFootRot = 0;

    if (motion === 'walk') {
      const c = t * walkSpeed;
      bodyY = -Math.abs(Math.sin(c)) * 10;
      bodyRot = Math.sin(c) * 0.045;
      headBob = -Math.abs(Math.sin(c - 0.35)) * 4;
      headTilt += Math.sin(c - 0.25) * 0.04;
      hairLagY = Math.abs(Math.sin(c - 0.6)) * 5.5;
      hairLagRot = -Math.sin(c - 0.55) * 0.06;
      stringSway = Math.sin(c - 0.45) * 7;
      leftFootY = -Math.max(0, Math.sin(c)) * 14;
      rightFootY = -Math.max(0, -Math.sin(c)) * 14;
      leftFootRot = Math.max(0, Math.sin(c)) * -0.18;
      rightFootRot = Math.max(0, -Math.sin(c)) * 0.18;
    } else if (motion === 'bounce') {
      const c = t * 5.4;
      const b = Math.abs(Math.sin(c));
      bodyY = -b * 14;
      scaleX = 1 + (1 - b) * 0.045 - b * 0.025;
      scaleY = 1 - (1 - b) * 0.04 + b * 0.035;
      headBob = -Math.abs(Math.sin(c - 0.25)) * 4;
      hairLagY = (1 - Math.abs(Math.sin(c - 0.55))) * 5;
      stringSway = Math.sin(c - 0.4) * 5;
    } else if (motion === 'popIn') {
      const p = clamp(t / 0.42, 0, 1);
      const s = easeOutBack(p);
      scaleX = lerp(0.65, 1, s);
      scaleY = lerp(1.22, 1, s);
      bodyY = (1 - s) * 24;
      hairLagY = (1 - p) * 8;
    } else if (motion === 'talk' || speakingAmt > 0.05) {
      const breath = Math.sin(t * 2.8);
      const talkPulse = Math.sin(t * 9.2) * (0.35 + speakingAmt * 0.65);
      bodyY = breath * 2.2 - Math.abs(talkPulse) * 2.4;
      scaleY = 1 + breath * 0.012 + Math.abs(talkPulse) * 0.014;
      scaleX = 1 - breath * 0.008 - Math.abs(talkPulse) * 0.01;
      headBob = -Math.abs(talkPulse) * 2.8;
      headTilt += Math.sin(t * 2.1) * 0.036 + talkPulse * 0.022;
      hairLagY = Math.abs(Math.sin(t * 9.2 - 0.5)) * 3.5;
      hairLagRot = -Math.sin(t * 2.1 - 0.45) * 0.042;
      stringSway = Math.sin(t * 3.2 - 0.3) * 3.2;
    } else {
      const breath = Math.sin(t * 2.5);
      bodyY = breath * 2.2;
      scaleY = 1 + breath * 0.011;
      scaleX = 1 - breath * 0.007;
      headBob = Math.sin(t * 2.5 - 0.35) * 1.6;
      headTilt += Math.sin(t * 1.45) * 0.02;
      hairLagY = Math.sin(t * 2.5 - 0.7) * 2.2;
      hairLagRot = -Math.sin(t * 1.45 - 0.5) * 0.026;
      stringSway = Math.sin(t * 1.9 - 0.4) * 2.2;
    }

    return {
      bodyY,
      bodyRot,
      scaleX,
      scaleY,
      headBob,
      headTilt,
      hairLagY,
      hairLagRot,
      stringSway,
      leftFootY,
      rightFootY,
      leftFootRot,
      rightFootRot,
    };
  }

  // --- Back Mullet Nape Layer (tapered boyish fluffy feathered mullet peeking neatly past collar) ---
  function drawBackMullet(ctx, lw, motionState) {
    ctx.save();
    ctx.translate(0, -176 + motionState.headBob + motionState.hairLagY * 0.55);
    ctx.rotate(motionState.headTilt * 0.8 + motionState.hairLagRot);

    // Tapered behind ears, flaring cleanly into spiky-soft feathered mullet tails just past the hoodie collar
    function traceMullet(c) {
      c.beginPath();
      c.moveTo(-64, -36);
      // Left feathered mullet flicks behind jaw/collar
      c.quadraticCurveTo(-68, -6, -72, 10);
      c.quadraticCurveTo(-61, 14, -55, 6);
      c.quadraticCurveTo(-58, 22, -46, 28);
      c.quadraticCurveTo(-36, 24, -32, 14);
      // Center nape mullet tail extending cleanly past collar rim
      c.quadraticCurveTo(-22, 34, -8, 33);
      c.quadraticCurveTo(0, 26, 8, 33);
      c.quadraticCurveTo(22, 34, 32, 14);
      // Right feathered mullet flicks
      c.quadraticCurveTo(36, 24, 46, 28);
      c.quadraticCurveTo(58, 22, 55, 6);
      c.quadraticCurveTo(61, 14, 72, 10);
      c.quadraticCurveTo(68, -6, 64, -36);
      c.closePath();
    }

    fillClipAndStroke(ctx, traceMullet, PALETTE.hairDark, lw, (c) => {
      // Soft dusty-pink tinted feathered nape tips
      c.fillStyle = PALETTE.hairPinkTint;
      c.globalAlpha = 0.62;
      c.beginPath();
      c.moveTo(-78, 6);
      c.quadraticCurveTo(0, 18, 78, 6);
      c.lineTo(78, 42);
      c.lineTo(-78, 42);
      c.closePath();
      c.fill();
    });

    ctx.restore();
  }

  // --- Lower Body: Short Chunky Sky Cyan Cargo Pants & Pure White Sneakers ---
  function drawLegsAndShoes(ctx, lw, motionState) {
    function drawSingleLeg(side, footY, footRot) {
      const cx = side * 24;
      ctx.save();
      ctx.translate(cx, footY);

      // Pure white casual sneaker with thin dark outsole
      ctx.save();
      ctx.translate(0, -10);
      ctx.rotate(footRot);

      function traceShoe(c) {
        c.beginPath();
        c.moveTo(-18, 6);
        c.bezierCurveTo(-20, -9, -11, -15, 2, -15);
        c.bezierCurveTo(16, -15, 24, -7, 23, 5);
        c.quadraticCurveTo(22, 10, 14, 10);
        c.lineTo(-14, 10);
        c.quadraticCurveTo(-19, 10, -18, 6);
        c.closePath();
      }

      fillClipAndStroke(ctx, traceShoe, PALETTE.white, lw, (c) => {
        c.fillStyle = PALETTE.whiteShadow;
        c.fillRect(-24, 3, 50, 8);
        c.fillStyle = PALETTE.outline;
        c.fillRect(-24, 6.2, 50, 5);
      });

      // Crisp sneaker lace ticks
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.52;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(side > 0 ? 1 : -7, -8);
      ctx.lineTo(side > 0 ? 7 : -1, -8);
      ctx.moveTo(side > 0 ? 3 : -9, -4);
      ctx.lineTo(side > 0 ? 9 : -3, -4);
      ctx.stroke();

      ctx.restore();

      // Short chunky Sky Cyan cargo pant leg
      function tracePant(c) {
        roundRectPath(c, -18, -72, 36, 51, 11);
      }

      fillClipAndStroke(ctx, tracePant, PALETTE.cargoBase, lw, (c) => {
        c.fillStyle = PALETTE.cargoShadow;
        c.fillRect(-22, -74, 44, 14);
        c.fillRect(side < 0 ? 10 : -20, -64, 10, 48);
      });

      // Utility cargo side flap pocket on outer thigh
      const px = side < 0 ? -23 : 11;
      roundRectPath(ctx, px, -55, 12, 22, 4);
      ctx.fillStyle = PALETTE.cargoBase;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.78;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(px + 1, -48);
      ctx.lineTo(px + 11, -48);
      ctx.stroke();

      ctx.restore();
    }

    drawSingleLeg(-1, motionState.leftFootY, motionState.leftFootRot);
    drawSingleLeg(1, motionState.rightFootY, motionState.rightFootRot);

    // Subtle waist bridge uniting both cargo legs beneath hoodie hem
    ctx.fillStyle = PALETTE.cargoBase;
    ctx.fillRect(-22, -74, 44, 16);
  }

  // --- Hoodie Torso Layer (Soft Sakura Pink + Crisp White Accent Stripes + White Drawstrings) ---
  function drawHoodieTorso(ctx, lw, motionState) {
    ctx.save();

    function traceHoodie(c) {
      c.beginPath();
      c.moveTo(-40, -172);
      c.bezierCurveTo(-59, -166, -68, -130, -62, -92);
      c.quadraticCurveTo(-59, -70, -48, -66);
      c.quadraticCurveTo(0, -61, 48, -66);
      c.quadraticCurveTo(59, -70, 62, -92);
      c.bezierCurveTo(68, -130, 59, -166, 40, -172);
      c.closePath();
    }

    fillClipAndStroke(ctx, traceHoodie, PALETTE.hoodieBase, lw, (c) => {
      // Soft upper chest highlight
      c.fillStyle = PALETTE.hoodieLight;
      c.beginPath();
      c.ellipse(0, -148, 34, 16, 0, 0, Math.PI * 2);
      c.fill();

      // Crisp white accent stripes tracing the outer hoodie shoulder edges
      for (const side of [-1, 1]) {
        c.beginPath();
        c.moveTo(side * 42, -174);
        c.bezierCurveTo(side * 60, -158, side * 66, -124, side * 60, -82);
        c.lineTo(side * 51, -84);
        c.bezierCurveTo(side * 56, -122, side * 51, -152, side * 34, -170);
        c.closePath();
        c.fillStyle = PALETTE.white;
        c.fill();
        c.strokeStyle = PALETTE.outline;
        c.lineWidth = lw * 0.62;
        c.stroke();
      }

      // Flat cel shadow directly beneath hood collar
      c.fillStyle = PALETTE.hoodieShadow;
      c.beginPath();
      c.ellipse(0, -166, 43, 15, 0, 0, Math.PI * 2);
      c.fill();

      // Bottom ribbed hem band
      c.fillStyle = PALETTE.hoodieShadow;
      c.fillRect(-66, -77, 132, 16);
      c.strokeStyle = PALETTE.outline;
      c.lineWidth = lw * 0.65;
      c.beginPath();
      c.moveTo(-64, -77);
      c.quadraticCurveTo(0, -73, 64, -77);
      c.stroke();
    });

    // Front kangaroo pocket
    ctx.beginPath();
    ctx.moveTo(-27, -110);
    ctx.lineTo(27, -110);
    ctx.quadraticCurveTo(36, -108, 37, -94);
    ctx.lineTo(34, -80);
    ctx.quadraticCurveTo(0, -76, -34, -80);
    ctx.lineTo(-37, -94);
    ctx.quadraticCurveTo(-36, -108, -27, -110);
    ctx.closePath();
    ctx.fillStyle = PALETTE.hoodieBase;
    ctx.fill();
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw * 0.72;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Subtle pocket opening crease ticks
    ctx.strokeStyle = PALETTE.hoodieShadow;
    ctx.lineWidth = lw * 0.52;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-30, -104);
    ctx.lineTo(-33, -85);
    ctx.moveTo(30, -104);
    ctx.lineTo(33, -85);
    ctx.stroke();

    // Cozy rolled hood collar rim hugging chin
    ctx.beginPath();
    ctx.moveTo(-45, -172);
    ctx.bezierCurveTo(-34, -155, 34, -155, 45, -172);
    ctx.bezierCurveTo(41, -183, 24, -186, 0, -185);
    ctx.bezierCurveTo(-24, -186, -41, -183, -45, -172);
    ctx.closePath();
    ctx.fillStyle = PALETTE.hoodieLight;
    ctx.fill();
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw * 0.88;
    ctx.stroke();

    // Inner shadow directly below chin
    ctx.beginPath();
    ctx.ellipse(0, -173, 20, 6.5, 0, 0, Math.PI * 2);
    ctx.fillStyle = PALETTE.hoodieShadow;
    ctx.fill();

    // Twin crisp white hood drawstrings with deterministic spring sway
    const sw = motionState.stringSway;
    function drawString(baseX, len, swayMul) {
      const tipX = baseX + sw * swayMul;
      const tipY = -163 + len;
      const ctrlX = baseX + sw * swayMul * 0.35;
      const ctrlY = -163 + len * 0.55;

      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(baseX, -163);
      ctx.quadraticCurveTo(ctrlX, ctrlY, tipX, tipY);
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 1.4;
      ctx.stroke();

      ctx.strokeStyle = PALETTE.white;
      ctx.lineWidth = lw * 0.66;
      ctx.stroke();
    }
    drawString(-14, 33, 0.9);
    drawString(14, 36, 1.05);

    ctx.restore();
  }

  // --- Head, Ears, Swappable Face, Glasses, and Boyish Fluffy Mullet Front Hair ---
  function drawHeadAndFace(ctx, lw, cfg, motionState) {
    const { expression, lookX, lookY, blinkAmt, mouthOpen } = cfg;

    ctx.save();
    ctx.translate(0, -176 + motionState.headBob);
    ctx.rotate(motionState.headTilt);

    // 1. Clean visible chibi side ears (keeps boyish silhouette unmistakable!)
    function drawEar(side) {
      ctx.save();
      ctx.translate(side * 75, -48);
      ctx.beginPath();
      ctx.ellipse(0, 0, 12.5, 16, side * 0.14, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(side * -1.5, 1, 5.2, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.skinShadow;
      ctx.fill();
      ctx.restore();
    }
    drawEar(-1);
    drawEar(1);

    // 2. Soft wide chibi squircle head with crisp complete chin/jaw outline
    function traceHead(c) {
      c.beginPath();
      c.moveTo(0, 4);
      c.bezierCurveTo(-50, 4, -76, -18, -75, -57);
      c.bezierCurveTo(-75, -106, -49, -134, 0, -134);
      c.bezierCurveTo(49, -134, 75, -106, 75, -57);
      c.bezierCurveTo(76, -18, 50, 4, 0, 4);
      c.closePath();
    }

    fillClipAndStroke(ctx, traceHead, PALETTE.skin, lw, (c) => {
      // Subtle soft shadow cast by front bangs across upper forehead
      c.fillStyle = PALETTE.skinShadow;
      c.globalAlpha = 0.28;
      c.beginPath();
      c.ellipse(0, -104, 72, 22, 0, 0, Math.PI * 2);
      c.fill();
    });

    // 3. Rosy cheek blush
    const strongBlush =
      expression === 'happy' || expression === 'laugh' || expression === 'excited' || expression === 'wink';
    ctx.save();
    ctx.fillStyle = PALETTE.blush;
    ctx.globalAlpha = strongBlush ? 0.88 : 0.42;
    ctx.beginPath();
    ctx.ellipse(-45, -25, 12.5, 6.5, 0, 0, Math.PI * 2);
    ctx.ellipse(45, -25, 12.5, 6.5, 0, 0, Math.PI * 2);
    ctx.fill();

    if (strongBlush) {
      ctx.strokeStyle = 'rgba(220, 80, 128, 0.55)';
      ctx.lineWidth = 2.5;
      ctx.lineCap = 'round';
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(s * 49, -28);
        ctx.lineTo(s * 45, -22);
        ctx.moveTo(s * 42, -28);
        ctx.lineTo(s * 38, -22);
        ctx.stroke();
      }
    }
    ctx.restore();

    // 4. Eyes (centered cleanly inside rectangular glasses frames at x = +-30, y = -48)
    drawEyes(ctx, lw, expression, lookX, lookY, blinkAmt);

    // 5. Minimal cute nose dot
    ctx.fillStyle = PALETTE.skinShadow;
    ctx.beginPath();
    ctx.ellipse(0, -34, 3.0, 2.0, 0, 0, Math.PI * 2);
    ctx.fill();

    // 6. Mouth (swappable + deterministic Whisper lip-sync)
    drawMouth(ctx, lw, expression, mouthOpen);

    // 7. Bold modern rectangular dark-framed glasses
    drawGlasses(ctx, lw);

    // 8. Front fluffy boyish mullet crown + choppy messy bangs + dusty-pink sheen
    drawFrontHair(ctx, lw, motionState);

    // 9. Eyebrows drawn cleanly above glasses rim (layered neatly so emotions never get buried by bangs!)
    drawEyebrows(ctx, lw, expression);

    ctx.restore();
  }

  function drawEyes(ctx, lw, expression, lookX, lookY, blinkAmt) {
    const lx = clamp(lookX, -1, 1);
    const ly = clamp(lookY, -1, 1);

    function drawSingleEye(side) {
      const ex = side * 30;
      const ey = -48;

      ctx.save();
      ctx.translate(ex, ey);

      const isClosedState = expression === 'happy' || expression === 'laugh' || (expression === 'wink' && side === 1);
      if (!isClosedState && blinkAmt > 0.72) {
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.92;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-12, 1);
        ctx.quadraticCurveTo(0, 5, 12, 1);
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (expression === 'happy') {
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.96;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(0, 6, 12, Math.PI * 1.15, Math.PI * 1.85);
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (expression === 'laugh') {
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.96;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        if (side < 0) {
          ctx.moveTo(-10, -7);
          ctx.lineTo(8, 0);
          ctx.lineTo(-10, 7);
        } else {
          ctx.moveTo(10, -7);
          ctx.lineTo(-8, 0);
          ctx.lineTo(10, 7);
        }
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (expression === 'wink' && side === 1) {
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.96;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(10, -6);
        ctx.lineTo(-7, 1);
        ctx.lineTo(10, 7);
        ctx.stroke();
        ctx.restore();
        return;
      }

      const rx = expression === 'surprised' ? 14.5 : 13.5;
      const ry = expression === 'surprised' ? 15.0 : 13.8;

      function traceEye(c) {
        c.beginPath();
        c.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      }

      traceEye(ctx);
      ctx.fillStyle = PALETTE.sclera;
      ctx.fill();

      ctx.save();
      traceEye(ctx);
      ctx.clip();

      let px = lx * 4.8;
      let py = ly * 4.0;
      if (expression === 'thinking' && lx === 0 && ly === 0) {
        px = 4.8;
        py = -3.2;
      }

      const irisR = expression === 'surprised' ? 5.6 : expression === 'worried' ? 6.4 : 8.2;
      ctx.beginPath();
      ctx.arc(px, py + 0.5, irisR, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.eyeIris;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py + 0.5, irisR * 0.55, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.eyePupil;
      ctx.fill();

      if (expression === 'excited') {
        ctx.fillStyle = PALETTE.white;
        ctx.beginPath();
        ctx.moveTo(px - 2, py - 6);
        ctx.lineTo(px - 0.5, py - 2.5);
        ctx.lineTo(px + 3, py - 1);
        ctx.lineTo(px - 0.5, py + 0.5);
        ctx.lineTo(px - 2, py + 4);
        ctx.lineTo(px - 3.5, py + 0.5);
        ctx.lineTo(px - 7, py - 1);
        ctx.lineTo(px - 3.5, py - 2.5);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px + 3.5, py + 3.5, 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = PALETTE.white;
        ctx.beginPath();
        ctx.arc(px - irisR * 0.34, py - irisR * 0.34, Math.max(2, irisR * 0.3), 0, Math.PI * 2);
        ctx.fill();
      }

      let lidDrop = blinkAmt * ry * 1.9;
      if (expression === 'deadpan') {
        lidDrop = Math.max(lidDrop, ry * 0.94);
      }

      if (expression === 'annoyed') {
        ctx.fillStyle = PALETTE.skin;
        ctx.beginPath();
        ctx.moveTo(-rx - 4, -ry - 4);
        ctx.lineTo(rx + 4, -ry - 4);
        ctx.lineTo(rx + 4, side < 0 ? 1 : -5);
        ctx.lineTo(-rx - 4, side < 0 ? -5 : 1);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.78;
        ctx.beginPath();
        ctx.moveTo(-rx - 2, side < 0 ? -5 : 1);
        ctx.lineTo(rx + 2, side < 0 ? 1 : -5);
        ctx.stroke();
      } else if (lidDrop > 0.5) {
        const lidY = -ry + lidDrop;
        ctx.fillStyle = PALETTE.skin;
        ctx.fillRect(-rx - 4, -ry - 4, rx * 2 + 8, lidDrop + 4);
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.8;
        ctx.beginPath();
        ctx.moveTo(-rx - 2, lidY);
        ctx.lineTo(rx + 2, lidY);
        ctx.stroke();
      }

      ctx.restore();

      traceEye(ctx);
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.72;
      ctx.stroke();

      ctx.restore();
    }

    drawSingleEye(-1);
    drawSingleEye(1);
  }

  function drawGlasses(ctx, lw) {
    ctx.save();
    const gLw = lw * 0.88;

    ctx.fillStyle = PALETTE.glassesTint;
    roundRectPath(ctx, -55, -66, 47, 36, 10);
    ctx.fill();
    roundRectPath(ctx, 8, -66, 47, 36, 10);
    ctx.fill();

    // Subtle crisp glass reflection tick
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
    ctx.lineWidth = 3.0;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-47, -58);
    ctx.lineTo(-39, -50);
    ctx.moveTo(16, -58);
    ctx.lineTo(24, -50);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = PALETTE.glassesFrame;
    ctx.lineWidth = gLw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    roundRectPath(ctx, -55, -66, 47, 36, 10);
    ctx.stroke();
    roundRectPath(ctx, 8, -66, 47, 36, 10);
    ctx.stroke();

    // Nose bridge & temple stems
    ctx.beginPath();
    ctx.moveTo(-8, -51);
    ctx.quadraticCurveTo(0, -54, 8, -51);
    ctx.moveTo(-55, -52);
    ctx.lineTo(-73, -51);
    ctx.moveTo(55, -52);
    ctx.lineTo(73, -51);
    ctx.stroke();

    ctx.restore();
  }

  function drawEyebrows(ctx, lw, expression) {
    ctx.save();
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw * 0.92;
    ctx.lineCap = 'round';

    if (expression === 'annoyed') {
      ctx.beginPath();
      ctx.moveTo(-45, -79);
      ctx.lineTo(-16, -70);
      ctx.moveTo(45, -79);
      ctx.lineTo(16, -70);
      ctx.stroke();
    } else if (expression === 'deadpan') {
      ctx.beginPath();
      ctx.moveTo(-45, -75);
      ctx.lineTo(-17, -75);
      ctx.moveTo(17, -75);
      ctx.lineTo(45, -75);
      ctx.stroke();
    } else if (expression === 'worried') {
      ctx.beginPath();
      ctx.moveTo(-46, -74);
      ctx.quadraticCurveTo(-32, -79, -17, -83);
      ctx.moveTo(46, -74);
      ctx.quadraticCurveTo(32, -79, 17, -83);
      ctx.stroke();
    } else if (expression === 'thinking') {
      ctx.beginPath();
      ctx.moveTo(-45, -76);
      ctx.quadraticCurveTo(-32, -78, -18, -75);
      ctx.moveTo(18, -80);
      ctx.quadraticCurveTo(32, -88, 45, -80);
      ctx.stroke();
    } else if (expression === 'surprised' || expression === 'excited') {
      ctx.beginPath();
      ctx.moveTo(-44, -79);
      ctx.quadraticCurveTo(-31, -88, -18, -81);
      ctx.moveTo(18, -81);
      ctx.quadraticCurveTo(31, -88, 44, -79);
      ctx.stroke();
    } else if (expression === 'wink') {
      ctx.beginPath();
      ctx.moveTo(-44, -78);
      ctx.quadraticCurveTo(-31, -84, -18, -79);
      ctx.moveTo(18, -76);
      ctx.quadraticCurveTo(31, -80, 44, -74);
      ctx.stroke();
    } else {
      const lift = expression === 'happy' || expression === 'laugh' ? -3 : 0;
      ctx.beginPath();
      ctx.moveTo(-43, -76 + lift);
      ctx.quadraticCurveTo(-31, -81 + lift, -18, -77 + lift);
      ctx.moveTo(18, -77 + lift);
      ctx.quadraticCurveTo(31, -81 + lift, 43, -76 + lift);
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawMouth(ctx, lw, expression, mouthOpen) {
    ctx.save();
    ctx.translate(0, -17);
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const open = clamp(mouthOpen, 0, 1);

    function drawOpenD(mw, mh, showTeeth) {
      function traceD(c) {
        c.beginPath();
        c.moveTo(-mw, -4);
        c.quadraticCurveTo(0, -2.5, mw, -4);
        c.bezierCurveTo(mw * 0.95, mh, mw * 0.45, mh, 0, mh);
        c.bezierCurveTo(-mw * 0.45, mh, -mw * 0.95, mh, -mw, -4);
        c.closePath();
      }
      fillClipAndStroke(ctx, traceD, PALETTE.mouthInner, lw * 0.76, (c) => {
        if (showTeeth) {
          c.fillStyle = PALETTE.white;
          c.fillRect(-mw, -5, mw * 2, 4.8);
        }
        // Cute coral tongue tucked low inside bottom third so dark mouth cavity stays clear
        c.fillStyle = PALETTE.tongue;
        c.beginPath();
        c.ellipse(0, mh + 2.5, mw * 0.62, mh * 0.48, 0, 0, Math.PI * 2);
        c.fill();
      });
    }

    // Active speaking / lip-sync modulates mouth cleanly
    if (open > 0.14) {
      const isNegative = expression === 'annoyed' || expression === 'worried';
      const mw = lerp(11, 18, open);
      const mh = lerp(6, 15, open);
      if (isNegative) {
        function traceNeg(c) {
          c.beginPath();
          c.moveTo(-mw, 5);
          c.quadraticCurveTo(0, -mh * 0.85, mw, 5);
          c.quadraticCurveTo(0, mh * 0.4, -mw, 5);
          c.closePath();
        }
        fillClipAndStroke(ctx, traceNeg, PALETTE.mouthInner, lw * 0.76, null);
      } else {
        drawOpenD(mw, mh, open > 0.65);
      }
      ctx.restore();
      return;
    }

    // Static expression mouths
    if (expression === 'happy') {
      drawOpenD(15.5, 11.5, false);
    } else if (expression === 'laugh') {
      drawOpenD(19.5, 15.5, true);
    } else if (expression === 'excited') {
      drawOpenD(18.0, 14.0, true);
    } else if (expression === 'surprised') {
      ctx.beginPath();
      ctx.ellipse(0, 2, 8.5, 10.5, 0, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.mouthInner;
      ctx.fill();
      ctx.lineWidth = lw * 0.78;
      ctx.stroke();
    } else if (expression === 'deadpan') {
      ctx.lineWidth = lw * 0.82;
      ctx.beginPath();
      ctx.moveTo(-11, 2);
      ctx.quadraticCurveTo(0, 1, 11, -0.5);
      ctx.stroke();
    } else if (expression === 'thinking') {
      ctx.lineWidth = lw * 0.78;
      ctx.beginPath();
      ctx.moveTo(-9, 2);
      ctx.bezierCurveTo(-3, -2, 3, 5, 10, 0);
      ctx.stroke();
    } else if (expression === 'annoyed') {
      ctx.lineWidth = lw * 0.82;
      ctx.beginPath();
      ctx.moveTo(-12, 5);
      ctx.quadraticCurveTo(0, -3, 12, 5);
      ctx.stroke();
    } else if (expression === 'worried') {
      ctx.lineWidth = lw * 0.78;
      ctx.beginPath();
      ctx.moveTo(-12, 4);
      ctx.bezierCurveTo(-6, -1, -2, 5, 0, 1);
      ctx.bezierCurveTo(2, 5, 6, -1, 12, 4);
      ctx.stroke();
    } else if (expression === 'wink') {
      ctx.lineWidth = lw * 0.82;
      ctx.beginPath();
      ctx.moveTo(-12, -1);
      ctx.quadraticCurveTo(1, 9, 15, -3);
      ctx.stroke();
    } else {
      ctx.lineWidth = lw * 0.82;
      ctx.beginPath();
      ctx.moveTo(-11, -1);
      ctx.quadraticCurveTo(0, 7, 11, -1);
      ctx.stroke();
    }

    ctx.restore();
  }

  // --- Front Boyish Fluffy Messy Hair Crown, Choppy Bangs & Dusty-Pink Highlights ---
  function drawFrontHair(ctx, lw, motionState) {
    ctx.save();

    // Playful top hair tuft (ahoge) with gentle secondary sway
    const tuftSway = motionState.hairLagRot * 42;
    ctx.beginPath();
    ctx.moveTo(-8, -135);
    ctx.bezierCurveTo(-12 + tuftSway * 0.5, -154, 10 + tuftSway, -166, 22 + tuftSway * 1.1, -154);
    ctx.bezierCurveTo(12 + tuftSway * 0.6, -150, 6, -142, 8, -135);
    ctx.closePath();
    ctx.fillStyle = PALETTE.hairBase;
    ctx.fill();
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw * 0.88;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Messy fluffy boyish mullet crown + short sideburns framing visible ears + choppy layered bangs
    function traceFrontHair(c) {
      c.beginPath();
      // Left short sideburn tip stopping cleanly in front of ear (keeps ears open & masculine!)
      c.moveTo(-71, -50);
      c.quadraticCurveTo(-84, -68, -81, -90);
      // Fluffy choppy left temple puff
      c.quadraticCurveTo(-90, -104, -77, -116);
      c.bezierCurveTo(-72, -136, -42, -146, -12, -144);
      // Subtle messy crown volume notch
      c.quadraticCurveTo(4, -148, 22, -143);
      c.bezierCurveTo(54, -144, 78, -128, 79, -110);
      // Fluffy choppy right temple puff
      c.quadraticCurveTo(91, -98, 81, -86);
      c.quadraticCurveTo(84, -66, 71, -50);
      // Step cleanly above right ear & sweep into choppy textured bangs (above glasses/brows!)
      c.quadraticCurveTo(68, -74, 61, -84);
      c.quadraticCurveTo(52, -77, 45, -83);
      c.quadraticCurveTo(38, -96, 30, -98);
      c.quadraticCurveTo(24, -81, 13, -79);
      c.quadraticCurveTo(6, -94, -1, -99);
      c.quadraticCurveTo(-8, -81, -20, -78);
      c.quadraticCurveTo(-28, -92, -36, -96);
      c.quadraticCurveTo(-44, -82, -53, -82);
      c.quadraticCurveTo(-63, -86, -65, -76);
      c.quadraticCurveTo(-68, -64, -71, -50);
      c.closePath();
    }

    fillClipAndStroke(ctx, traceFrontHair, PALETTE.hairBase, lw, (c) => {
      // Crisp flat dusty-pink (#C96D8F) indie editorial hair sheen bands across crown
      c.fillStyle = PALETTE.hairPinkTint;
      c.globalAlpha = 0.76;
      c.beginPath();
      c.moveTo(-60, -115);
      c.quadraticCurveTo(-30, -129, -8, -121);
      c.quadraticCurveTo(-28, -112, -56, -105);
      c.closePath();
      c.fill();

      c.beginPath();
      c.moveTo(8, -122);
      c.quadraticCurveTo(36, -129, 62, -114);
      c.quadraticCurveTo(34, -110, 12, -114);
      c.closePath();
      c.fill();

      // Subtle rose-tinted highlight on lower choppy bang tips
      c.fillStyle = PALETTE.hairPinkSoft;
      c.globalAlpha = 0.45;
      c.beginPath();
      c.ellipse(-20, -82, 11, 7, 0.2, 0, Math.PI * 2);
      c.ellipse(15, -83, 11, 7, -0.2, 0, Math.PI * 2);
      c.fill();
    });

    // Clean minimal internal strand creases for fluffy boyish texture
    ctx.strokeStyle = PALETTE.outline;
    ctx.lineWidth = lw * 0.56;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-36, -96);
    ctx.quadraticCurveTo(-30, -112, -18, -122);
    ctx.moveTo(-1, -99);
    ctx.quadraticCurveTo(4, -114, 14, -122);
    ctx.moveTo(30, -98);
    ctx.quadraticCurveTo(36, -110, 44, -116);
    ctx.stroke();

    ctx.restore();
  }

  // --- Detached Floating Expressive Hands Library ---
  function drawDetachedHand(ctx, lw, handSpec, handCuff) {
    if (!handSpec) return;
    const { shape = 'fist', x = 0, y = 0, rot = 0, flipX = 1, scale = 1 } = handSpec;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.scale(flipX * scale, scale);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (handCuff) {
      ctx.save();
      roundRectPath(ctx, -14, 10, 28, 13, 6);
      ctx.fillStyle = PALETTE.hoodieBase;
      ctx.fill();
      ctx.fillStyle = PALETTE.white;
      ctx.fillRect(6, 11, 6, 11);
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.85;
      roundRectPath(ctx, -14, 10, 28, 13, 6);
      ctx.stroke();
      ctx.restore();
    }

    if (shape === 'point') {
      ctx.beginPath();
      ctx.moveTo(-13, 12);
      ctx.quadraticCurveTo(-17, 1, -13, -8);
      ctx.quadraticCurveTo(-11, -13, -7, -12);
      ctx.lineTo(-7, -31);
      ctx.arc(-1, -31, 6, Math.PI, 0, false);
      ctx.lineTo(5, -11);
      ctx.quadraticCurveTo(15, -10, 16, 1);
      ctx.quadraticCurveTo(16, 13, 2, 15);
      ctx.quadraticCurveTo(-10, 16, -13, 12);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.92;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(-7, -6);
      ctx.quadraticCurveTo(3, -3, 5, 5);
      ctx.lineWidth = lw * 0.6;
      ctx.stroke();
    } else if (shape === 'thumbsUp') {
      ctx.beginPath();
      ctx.moveTo(-14, 12);
      ctx.quadraticCurveTo(-16, -4, -10, -10);
      ctx.lineTo(-7, -27);
      ctx.arc(-1, -27, 6, Math.PI, 0, false);
      ctx.lineTo(5, -10);
      ctx.quadraticCurveTo(17, -9, 17, 2);
      ctx.quadraticCurveTo(17, 14, 4, 15);
      ctx.lineTo(-10, 15);
      ctx.quadraticCurveTo(-14, 15, -14, 12);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.92;
      ctx.stroke();

      ctx.lineWidth = lw * 0.56;
      ctx.beginPath();
      ctx.moveTo(4, -2);
      ctx.lineTo(15, -2);
      ctx.moveTo(4, 5);
      ctx.lineTo(15, 5);
      ctx.stroke();
    } else if (shape === 'peace') {
      ctx.beginPath();
      ctx.moveTo(-13, 12);
      ctx.quadraticCurveTo(-16, 1, -13, -9);
      ctx.lineTo(-17, -28);
      ctx.arc(-11.5, -29, 5.6, Math.PI * 1.1, Math.PI * 0.05, false);
      ctx.lineTo(-3, -11);
      ctx.lineTo(4, -30);
      ctx.arc(9.5, -29, 5.6, Math.PI * 0.95, -Math.PI * 0.1, false);
      ctx.lineTo(12, -9);
      ctx.quadraticCurveTo(18, -5, 16, 6);
      ctx.quadraticCurveTo(14, 15, 1, 15);
      ctx.quadraticCurveTo(-10, 15, -13, 12);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();

      ctx.lineWidth = lw * 0.58;
      ctx.beginPath();
      ctx.moveTo(-8, -3);
      ctx.quadraticCurveTo(2, -1, 7, 5);
      ctx.stroke();
    } else if (shape === 'ok') {
      // Unmistakable OK hand: big open pinched ring on left + 3 short fanned fingers on upper right
      ctx.beginPath();
      ctx.moveTo(-14, 12);
      ctx.quadraticCurveTo(-20, 0, -14, -10);
      ctx.quadraticCurveTo(-8, -15, -1, -12);
      // 3 fanned fingertips
      ctx.lineTo(1, -24);
      ctx.arc(5.5, -24, 4.4, Math.PI, 0, false);
      ctx.lineTo(9.5, -15);
      ctx.lineTo(13, -22);
      ctx.arc(17, -21, 4.2, Math.PI * 1.1, 0.1, false);
      ctx.lineTo(19, -4);
      ctx.quadraticCurveTo(19, 13, 4, 15);
      ctx.quadraticCurveTo(-9, 16, -14, 12);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();

      // Clear bold pinched O-hole in center-left of hand
      ctx.beginPath();
      ctx.arc(-4.5, 1.5, 6.2, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.white;
      ctx.fill();
      ctx.lineWidth = lw * 0.72;
      ctx.stroke();
    } else if (shape === 'open') {
      ctx.beginPath();
      ctx.moveTo(-13, 13);
      ctx.quadraticCurveTo(-21, 5, -21, -2);
      ctx.arc(-16.5, -4, 4.8, Math.PI * 1.15, Math.PI * 0.1, false);
      ctx.lineTo(-11, -10);
      ctx.lineTo(-11, -22);
      ctx.arc(-6, -22, 5, Math.PI, 0, false);
      ctx.lineTo(-1, -24);
      ctx.arc(4, -24, 5, Math.PI, 0, false);
      ctx.lineTo(9, -20);
      ctx.arc(13.5, -19, 4.6, Math.PI, 0, false);
      ctx.lineTo(17, 2);
      ctx.quadraticCurveTo(16, 15, 2, 15);
      ctx.quadraticCurveTo(-9, 15, -13, 13);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();

      ctx.strokeStyle = PALETTE.skinShadow;
      ctx.lineWidth = lw * 0.52;
      ctx.beginPath();
      ctx.arc(2, 5, 7, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
    } else if (shape === 'phone') {
      ctx.save();
      ctx.rotate(-0.14);
      roundRectPath(ctx, -18, -38, 34, 56, 7);
      ctx.fillStyle = PALETTE.phoneBody;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.85;
      ctx.stroke();

      roundRectPath(ctx, -13, -31, 24, 40, 3);
      ctx.fillStyle = PALETTE.phoneScreen;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-8, -24);
      ctx.lineTo(2, -14);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(2, 4, 15, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(-8, -1, 7, 5, -0.3, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.lineWidth = lw * 0.72;
      ctx.stroke();
    } else if (shape === 'chin') {
      ctx.beginPath();
      ctx.moveTo(-14, 10);
      ctx.quadraticCurveTo(-18, -2, -10, -10);
      ctx.lineTo(-4, -18);
      ctx.quadraticCurveTo(2, -21, 7, -14);
      ctx.quadraticCurveTo(17, -12, 16, 2);
      ctx.quadraticCurveTo(15, 13, 1, 14);
      ctx.quadraticCurveTo(-10, 14, -14, 10);
      ctx.closePath();
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.9;
      ctx.stroke();

      ctx.lineWidth = lw * 0.56;
      ctx.beginPath();
      ctx.moveTo(-3, -6);
      ctx.quadraticCurveTo(5, -5, 9, 2);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, 15.5, 0, Math.PI * 2);
      ctx.fillStyle = PALETTE.skin;
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.92;
      ctx.stroke();

      ctx.lineWidth = lw * 0.62;
      ctx.beginPath();
      ctx.arc(-4.5, -2.5, 6.2, -0.4, Math.PI * 0.75);
      ctx.stroke();
    }

    ctx.restore();
  }

  // Resolve left/right detached hand placements & deterministic motion from pose name
  function resolveHands(pose, t, motionState, leftOverride, rightOverride) {
    const floatA = Math.sin(t * 3.1) * 4;
    const floatB = Math.sin(t * 3.1 + 1.2) * 4;
    const by = motionState.bodyY * 0.6;

    let left = { shape: 'fist', x: -80, y: -104 + by + floatA, rot: 0.14, flipX: -1, scale: 1 };
    let right = { shape: 'fist', x: 80, y: -104 + by + floatB, rot: -0.14, flipX: 1, scale: 1 };

    switch (pose) {
      case 'wave':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.5, rot: 0.12, flipX: -1, scale: 1 };
        right = {
          shape: 'open',
          x: 100,
          y: -214 + by + Math.sin(t * 4.5) * 4,
          rot: 0.25 + Math.sin(t * 9.5) * 0.28,
          flipX: 1,
          scale: 1.05,
        };
        break;
      case 'pointUp':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.6, rot: 0.12, flipX: -1, scale: 1 };
        right = {
          shape: 'point',
          x: 98,
          y: -242 + by + Math.sin(t * 5.2) * 6,
          rot: 0.08 + Math.sin(t * 5.2) * 0.06,
          flipX: 1,
          scale: 1.08,
        };
        break;
      case 'pointLeft':
        left = {
          shape: 'point',
          x: -108 + Math.sin(t * 5.2) * 5,
          y: -146 + by,
          rot: -Math.PI * 0.48,
          flipX: -1,
          scale: 1.06,
        };
        right = { shape: 'fist', x: 76, y: -102 + by + floatB * 0.6, rot: -0.12, flipX: 1, scale: 1 };
        break;
      case 'pointRight':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.6, rot: 0.12, flipX: -1, scale: 1 };
        right = {
          shape: 'point',
          x: 108 + Math.sin(t * 5.2) * 5,
          y: -146 + by,
          rot: Math.PI * 0.48,
          flipX: 1,
          scale: 1.06,
        };
        break;
      case 'thumbsUp':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.6, rot: 0.1, flipX: -1, scale: 1 };
        right = {
          shape: 'thumbsUp',
          x: 96,
          y: -158 + by + Math.sin(t * 4.8) * 5,
          rot: 0.12 + Math.sin(t * 4.8) * 0.08,
          flipX: 1,
          scale: 1.08,
        };
        break;
      case 'peace':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.5, rot: 0.1, flipX: -1, scale: 1 };
        right = {
          shape: 'peace',
          x: 98,
          y: -200 + by + Math.sin(t * 4.2) * 4,
          rot: 0.16 + Math.sin(t * 4.2) * 0.08,
          flipX: 1,
          scale: 1.06,
        };
        break;
      case 'okSign':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.5, rot: 0.1, flipX: -1, scale: 1 };
        right = {
          shape: 'ok',
          x: 102,
          y: -188 + by + Math.sin(t * 4.0) * 4,
          rot: 0.08 + Math.sin(t * 4.0) * 0.06,
          flipX: 1,
          scale: 1.08,
        };
        break;
      case 'chinThink':
        left = { shape: 'fist', x: -56, y: -106 + by + floatA * 0.35, rot: 0.35, flipX: -1, scale: 0.96 };
        right = {
          shape: 'chin',
          x: 20,
          y: -165 + by + motionState.headBob + Math.sin(t * 2.5) * 1.8,
          rot: -0.18,
          flipX: 1,
          scale: 1.0,
        };
        break;
      case 'shrug':
        left = {
          shape: 'open',
          x: -98,
          y: -146 + by + Math.sin(t * 4.0) * 5,
          rot: -0.58,
          flipX: -1,
          scale: 1.04,
        };
        right = {
          shape: 'open',
          x: 98,
          y: -146 + by + Math.sin(t * 4.0 + 0.4) * 5,
          rot: 0.58,
          flipX: 1,
          scale: 1.04,
        };
        break;
      case 'cheer':
        // Raised wide & high above shoulders (clear of ears!)
        left = {
          shape: 'open',
          x: -102,
          y: -272 + by + Math.sin(t * 8.5) * 8,
          rot: -0.34,
          flipX: -1,
          scale: 1.02,
        };
        right = {
          shape: 'open',
          x: 102,
          y: -272 + by + Math.sin(t * 8.5 + 0.5) * 8,
          rot: 0.34,
          flipX: 1,
          scale: 1.02,
        };
        break;
      case 'hips':
        left = { shape: 'fist', x: -66, y: -100 + by * 0.8, rot: 0.28, flipX: -1, scale: 0.96 };
        right = { shape: 'fist', x: 66, y: -100 + by * 0.8, rot: -0.28, flipX: 1, scale: 0.96 };
        break;
      case 'holdPhone':
        left = { shape: 'fist', x: -76, y: -102 + by + floatA * 0.5, rot: 0.14, flipX: -1, scale: 1 };
        right = {
          shape: 'phone',
          x: 88,
          y: -146 + by + Math.sin(t * 3.0) * 3.5,
          rot: 0.08,
          flipX: 1,
          scale: 1.06,
        };
        break;
      case 'present':
        left = {
          shape: 'open',
          x: -90,
          y: -130 + by + Math.sin(t * 4.8) * 5,
          rot: -0.35 + Math.sin(t * 4.8) * 0.08,
          flipX: -1,
          scale: 1.02,
        };
        right = {
          shape: 'open',
          x: 102,
          y: -162 + by + Math.sin(t * 4.8 + 1.1) * 6,
          rot: 0.42 + Math.sin(t * 4.8 + 1.1) * 0.1,
          flipX: 1,
          scale: 1.05,
        };
        break;
      case 'idle':
      default:
        break;
    }

    if (leftOverride === false) left = null;
    else if (leftOverride && typeof leftOverride === 'object') left = Object.assign({}, left, leftOverride);

    if (rightOverride === false) right = null;
    else if (rightOverride && typeof rightOverride === 'object') right = Object.assign({}, right, rightOverride);

    return { left, right };
  }

  // --- Optional Floating Comic Signifiers (?, !, OK!, sparkle, anger, sweat, idea) ---
  function drawComicFx(ctx, lw, fx, t) {
    if (!fx || fx === 'none') return;
    const bob = Math.sin(t * 5.2) * 5;

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (fx === 'question') {
      ctx.translate(94, -296 + bob);
      ctx.rotate(0.14 + Math.sin(t * 3.6) * 0.06);
      ctx.font = "900 54px 'PiNianceDisplay', 'Poppins', 'Arial Black', sans-serif";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = lw * 1.7;
      ctx.strokeStyle = PALETTE.outline;
      ctx.strokeText('?', 0, 0);
      ctx.fillStyle = '#3EB4D4';
      ctx.fillText('?', 0, 0);
    } else if (fx === 'exclaim') {
      ctx.translate(92, -298 + bob);
      ctx.rotate(0.12);
      ctx.font = "900 56px 'PiNianceDisplay', 'Poppins', 'Arial Black', sans-serif";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = lw * 1.7;
      ctx.strokeStyle = PALETTE.outline;
      ctx.strokeText('!', 0, 0);
      ctx.fillStyle = '#FF6B6B';
      ctx.fillText('!', 0, 0);
    } else if (fx === 'ok') {
      ctx.translate(106, -278 + bob * 0.7);
      ctx.rotate(-0.1);
      ctx.font = "900 40px 'PiNianceDisplay', 'Poppins', 'Arial Black', sans-serif";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = lw * 1.6;
      ctx.strokeStyle = PALETTE.outline;
      ctx.strokeText('OK!', 0, 0);
      ctx.fillStyle = '#FFD43B';
      ctx.fillText('OK!', 0, 0);
    } else if (fx === 'sparkle') {
      const stars = [
        { x: -96, y: -286, r: 15, phase: 0 },
        { x: 98, y: -294, r: 19, phase: 1.5 },
        { x: 112, y: -242, r: 11, phase: 2.7 },
      ];
      for (const st of stars) {
        const sc = 0.78 + 0.25 * Math.sin(t * 6.5 + st.phase);
        ctx.save();
        ctx.translate(st.x, st.y + bob * 0.5);
        ctx.scale(sc, sc);
        ctx.beginPath();
        ctx.moveTo(0, -st.r);
        ctx.quadraticCurveTo(st.r * 0.16, -st.r * 0.16, st.r, 0);
        ctx.quadraticCurveTo(st.r * 0.16, st.r * 0.16, 0, st.r);
        ctx.quadraticCurveTo(-st.r * 0.16, st.r * 0.16, -st.r, 0);
        ctx.quadraticCurveTo(-st.r * 0.16, -st.r * 0.16, 0, -st.r);
        ctx.closePath();
        ctx.fillStyle = '#FFD43B';
        ctx.fill();
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = lw * 0.75;
        ctx.stroke();
        ctx.restore();
      }
    } else if (fx === 'anger') {
      const pulse = 1 + Math.sin(t * 14) * 0.08;
      ctx.translate(64, -290);
      ctx.scale(pulse, pulse);
      ctx.strokeStyle = '#FF5252';
      ctx.lineWidth = lw * 1.1;
      for (const a of [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5]) {
        ctx.save();
        ctx.rotate(a + 0.35);
        ctx.beginPath();
        ctx.moveTo(4, -14);
        ctx.quadraticCurveTo(5, -5, 14, -4);
        ctx.stroke();
        ctx.restore();
      }
    } else if (fx === 'sweat') {
      const drop = (t * 28) % 16;
      ctx.translate(76, -264 + drop * 0.5);
      ctx.beginPath();
      ctx.moveTo(0, -14);
      ctx.bezierCurveTo(10, -1, 10, 11, 0, 12);
      ctx.bezierCurveTo(-10, 11, -10, -1, 0, -14);
      ctx.closePath();
      ctx.fillStyle = '#6BD4F5';
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.75;
      ctx.stroke();
    } else if (fx === 'idea') {
      ctx.translate(0, -372 + bob * 0.8);
      ctx.beginPath();
      ctx.arc(0, -6, 17, Math.PI * 0.78, Math.PI * 0.22, false);
      ctx.lineTo(8, 12);
      ctx.lineTo(-8, 12);
      ctx.closePath();
      ctx.fillStyle = '#FFE066';
      ctx.fill();
      ctx.strokeStyle = PALETTE.outline;
      ctx.lineWidth = lw * 0.85;
      ctx.stroke();

      roundRectPath(ctx, -7, 12, 14, 7, 3);
      ctx.fillStyle = '#B0BCC9';
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = '#FFB703';
      ctx.lineWidth = lw * 0.85;
      for (let i = 0; i < 5; i++) {
        const ang = -Math.PI * 0.85 + (i / 4) * (Math.PI * 0.7);
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * 23, -6 + Math.sin(ang) * 23);
        ctx.lineTo(Math.cos(ang) * 32, -6 + Math.sin(ang) * 32);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  // --- Core Unbordered Rig Renderer (in character-local coordinate space, feet at (0, 0)) ---
  function drawCoreRig(ctx, opts) {
    const {
      t = 0,
      expression = 'neutral',
      pose = 'idle',
      motion = 'idle',
      lookX = 0,
      lookY = 0,
      blink = 'auto',
      speaking = false,
      timing = null,
      mouthOpen = null,
      fx = 'none',
      lineWidth = 5.5,
      handCuff = false,
      leftHand = null,
      rightHand = null,
      framing = 'full',
    } = opts;

    const effMouthOpen = mouthOpen != null ? clamp(mouthOpen, 0, 1) : sampleSpeechOpenness(timing, t, speaking);
    const effBlink = typeof blink === 'number' ? clamp(blink, 0, 1) : blink === 'auto' ? sampleAutoBlink(t) : 0;
    const motionState = computeMotionState(motion, t, effMouthOpen, opts);

    ctx.save();

    if (framing === 'waistUp') {
      ctx.translate(0, 68);
      ctx.beginPath();
      ctx.rect(-230, -480, 460, 412);
      ctx.clip();
    } else if (framing === 'bust') {
      ctx.translate(0, 138);
      ctx.beginPath();
      ctx.rect(-230, -480, 460, 342);
      ctx.clip();
    }

    ctx.translate(0, motionState.bodyY);
    ctx.scale(motionState.scaleX, motionState.scaleY);
    ctx.rotate(motionState.bodyRot);

    // 1. Back mullet hair layer
    drawBackMullet(ctx, lineWidth, motionState);

    // 2. Short cargo pants & pure white sneakers
    if (framing !== 'bust') {
      drawLegsAndShoes(ctx, lineWidth, motionState);
    }

    // 3. Soft Sakura Pink hoodie torso + crisp white stripes & drawstrings
    drawHoodieTorso(ctx, lineWidth, motionState);

    // 4. Head, ears, swappable face, glasses, boyish fluffy mullet bangs, eyebrows
    drawHeadAndFace(
      ctx,
      lineWidth,
      {
        expression,
        lookX,
        lookY,
        blinkAmt: effBlink,
        mouthOpen: effMouthOpen,
      },
      motionState
    );

    // 5. Detached floating expressive hands
    if (framing !== 'bust' || leftHand || rightHand) {
      const hands = resolveHands(pose, t, motionState, leftHand, rightHand);
      if (hands.left) drawDetachedHand(ctx, lineWidth, hands.left, handCuff);
      if (hands.right) drawDetachedHand(ctx, lineWidth, hands.right, handCuff);
    }

    // 6. Floating comic signifier FX
    drawComicFx(ctx, lineWidth, fx, t);

    ctx.restore();
  }

  // --- Cached Offscreen Buffer Pool for Crisp White Die-Cut Sticker Outline ---
  const stickerPool = { char: null, sil: null };

  function ensureStickerBuffers(w, h) {
    if (typeof document === 'undefined') return null;
    if (!stickerPool.char) {
      stickerPool.char = document.createElement('canvas');
      stickerPool.sil = document.createElement('canvas');
    }
    if (stickerPool.char.width !== w || stickerPool.char.height !== h) {
      stickerPool.char.width = w;
      stickerPool.char.height = h;
      stickerPool.sil.width = w;
      stickerPool.sil.height = h;
    }
    return {
      charCanvas: stickerPool.char,
      charCtx: stickerPool.char.getContext('2d'),
      silCanvas: stickerPool.sil,
      silCtx: stickerPool.sil.getContext('2d'),
    };
  }

  /**
   * Public draw entry point.
   * Anchors character feet (or bottom clip line in waistUp/bust framing) at (x, y).
   */
  function draw(ctx, opts = {}) {
    const {
      x = 540,
      y = 1480,
      scale = 1,
      facing = 1,
      shadow = true,
      framing = 'full',
      stickerBorder = false,
    } = opts;

    if (shadow && framing === 'full') {
      ctx.save();
      ctx.fillStyle = 'rgba(20, 26, 40, 0.22)';
      ctx.beginPath();
      ctx.ellipse(x, y + 4 * scale, 64 * scale, 14 * scale, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (!stickerBorder) {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale * facing, scale);
      drawCoreRig(ctx, opts);
      ctx.restore();
      return;
    }

    const borderCfg =
      typeof stickerBorder === 'object'
        ? stickerBorder
        : { width: 10, color: '#FFFFFF', shadow: true };
    const borderW = (borderCfg.width ?? 10) * Math.max(0.7, scale);
    const borderColor = borderCfg.color ?? '#FFFFFF';
    const dropShadow = borderCfg.shadow !== false;

    const localLeft = -185;
    const localRight = 185;
    const localTop = -430;
    const localBottom = 35;
    const pad = Math.ceil(borderW + 24);
    const bufW = Math.ceil((localRight - localLeft) * scale) + pad * 2;
    const bufH = Math.ceil((localBottom - localTop) * scale) + pad * 2;
    const originX = pad - localLeft * scale;
    const originY = pad - localTop * scale;

    const bufs = ensureStickerBuffers(bufW, bufH);
    if (!bufs) {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale * facing, scale);
      drawCoreRig(ctx, opts);
      ctx.restore();
      return;
    }

    const { charCanvas, charCtx, silCanvas, silCtx } = bufs;
    charCtx.setTransform(1, 0, 0, 1, 0, 0);
    charCtx.clearRect(0, 0, bufW, bufH);
    charCtx.save();
    charCtx.translate(originX, originY);
    charCtx.scale(scale * facing, scale);
    drawCoreRig(charCtx, opts);
    charCtx.restore();

    silCtx.setTransform(1, 0, 0, 1, 0, 0);
    silCtx.globalCompositeOperation = 'source-over';
    silCtx.clearRect(0, 0, bufW, bufH);
    silCtx.drawImage(charCanvas, 0, 0);
    silCtx.globalCompositeOperation = 'source-in';
    silCtx.fillStyle = borderColor;
    silCtx.fillRect(0, 0, bufW, bufH);
    silCtx.globalCompositeOperation = 'source-over';

    const destX = x - originX;
    const destY = y - originY;
    ctx.save();

    if (dropShadow) {
      ctx.save();
      ctx.shadowColor = 'rgba(12, 16, 28, 0.28)';
      ctx.shadowBlur = Math.max(10, borderW * 1.4);
      ctx.shadowOffsetY = Math.max(4, borderW * 0.45);
      ctx.drawImage(silCanvas, destX, destY);
      ctx.restore();
    }

    const steps = 28;
    if (borderW > 6) {
      const innerR = borderW * 0.55;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        ctx.drawImage(silCanvas, destX + Math.cos(a) * innerR, destY + Math.sin(a) * innerR);
      }
    }
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      ctx.drawImage(silCanvas, destX + Math.cos(a) * borderW, destY + Math.sin(a) * borderW);
    }

    ctx.drawImage(charCanvas, destX, destY);
    ctx.restore();
  }

  const RadenianceRig = {
    VERSION: '1.1.0',
    PALETTE,
    EXPRESSIONS,
    POSES,
    FX_TYPES,
    draw,
    sampleSpeechOpenness,
    sampleAutoBlink,
  };

  global.RadenianceRig = RadenianceRig;

  if (global.PiNianceKit && typeof global.PiNianceKit === 'object') {
    global.PiNianceKit.drawRadeniance = draw;
    global.PiNianceKit.RadenianceRig = RadenianceRig;
  }
})(typeof window !== 'undefined' ? window : globalThis);
