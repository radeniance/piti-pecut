#!/usr/bin/env node
/**
 * PiNiance Browser Pilot (Zero-dependency Node 22+ CDP Controller)
 * Launches/reuses a dedicated persistent Chrome profile on port 9222,
 * injects a real Sakura Pink (#EE6B98) visual cursor + mini PiNiance head + live status pill,
 * and clicks authentic DOM elements via Chrome DevTools Protocol Input.dispatchMouseEvent.
 *
 * Usage:
 *   node scripts/browser-pilot.mjs <action> [query_or_url]
 * Actions:
 *   yt_music_play      <song query>
 *   yt_music_queue     <song query>
 *   yt_music_toggle
 *   youtube_play       <video/channel query>
 *   open_and_highlight <https url>
 *   smoke_test
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CDP_PORT = Number(process.env.PINIANCE_CDP_PORT || 9222);
const CDP_HTTP = `http://127.0.0.1:${CDP_PORT}`;
const PROFILE_DIR =
  process.env.PINIANCE_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'PiNiance', 'chrome-pilot');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeExecutable() {
  const candidates = [
    process.env.PINIANCE_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function listTargets() {
  const res = await fetch(`${CDP_HTTP}/json/list`, { signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(`CDP HTTP ${res.status}`);
  return await res.json();
}

async function ensureChromeReady() {
  try {
    return await listTargets();
  } catch {
    const chromePath = findChromeExecutable();
    if (!chromePath) {
      throw new Error('Google Chrome / Edge executable not found on this machine.');
    }
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const child = spawn(
      chromePath,
      [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${PROFILE_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,820',
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();

    for (let i = 0; i < 30; i++) {
      await sleep(300);
      try {
        return await listTargets();
      } catch {
        // Still booting
      }
    }
    throw new Error(`Timed out waiting for PiNiance Chrome CDP on port ${CDP_PORT}`);
  }
}

async function pickOrOpenTab(targets, matchHost, initialUrl) {
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  let target =
    pages.find((t) => matchHost && String(t.url || '').includes(matchHost)) ||
    pages.find((t) => String(t.url || '') === 'about:blank') ||
    pages[0];

  if (!target) {
    const res = await fetch(`${CDP_HTTP}/json/new?${encodeURIComponent(initialUrl || 'about:blank')}`, {
      method: 'PUT',
    });
    target = await res.json();
  }
  return target;
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket timeout')), 8000);
      this.ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      this.ws.onerror = (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WS error: ${err.message || 'failed'}`));
      };
    });
    this.ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {
        // Ignore malformed CDP message
      }
    };
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJS(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'JS evaluation failed';
      throw new Error(detail);
    }
    return res.result ? res.result.value : undefined;
  }

  async navigate(url) {
    await this.send('Page.bringToFront');
    await this.send('Page.navigate', { url });
    await sleep(1600);
    for (let i = 0; i < 20; i++) {
      const ready = await this.evalJS('document.readyState').catch(() => 'loading');
      if (ready === 'complete' || ready === 'interactive') break;
      await sleep(300);
    }
    await sleep(700);
  }

  async injectCursor(statusText, x = 220, y = 160) {
    const safeStatus = JSON.stringify(statusText);
    await this.evalJS(`(() => {
      let style = document.getElementById('__piniance_pilot_style__');
      if (!style) {
        style = document.createElement('style');
        style.id = '__piniance_pilot_style__';
        style.textContent = \`
          #__piniance_pilot_cursor__ {
            position: fixed;
            left: 0; top: 0;
            z-index: 2147483647;
            pointer-events: none;
            display: flex;
            align-items: flex-start;
            gap: 6px;
            transition: transform 520ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease;
            font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
          }
          #__piniance_pilot_pill__ {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            margin-top: 14px;
            padding: 6px 12px 6px 7px;
            border-radius: 9999px;
            background: rgba(14, 17, 22, 0.92);
            color: #F4F7FA;
            font-size: 12px;
            font-weight: 600;
            letter-spacing: 0.01em;
            border: 1.5px solid #EE6B98;
            box-shadow: 0 8px 26px rgba(238, 107, 152, 0.35), 0 0 0 2px rgba(62, 180, 212, 0.22);
            backdrop-filter: blur(8px);
            white-space: nowrap;
          }
          .__piniance_ripple__ {
            position: fixed;
            width: 34px; height: 34px;
            margin-left: -17px; margin-top: -17px;
            border-radius: 9999px;
            border: 2.5px solid #EE6B98;
            box-shadow: 0 0 18px rgba(238, 107, 152, 0.8);
            pointer-events: none;
            z-index: 2147483646;
            animation: __piniance_pop__ 550ms ease-out forwards;
          }
          @keyframes __piniance_pop__ {
            0% { transform: scale(0.35); opacity: 1; }
            100% { transform: scale(1.85); opacity: 0; }
          }
        \`;
        (document.head || document.documentElement).appendChild(style);
      }

      let root = document.getElementById('__piniance_pilot_cursor__');
      if (!root) {
        const SVG_NS = 'http://www.w3.org/2000/svg';
        const svgEl = (tag, attrs) => {
          const n = document.createElementNS(SVG_NS, tag);
          for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
          return n;
        };

        root = document.createElement('div');
        root.id = '__piniance_pilot_cursor__';

        const arrow = svgEl('svg', { width: 24, height: 24, viewBox: '0 0 24 24', fill: 'none' });
        arrow.style.filter = 'drop-shadow(0 3px 8px rgba(238,107,152,0.75))';
        arrow.style.flexShrink = '0';
        arrow.appendChild(svgEl('path', {
          d: 'M4 2.5L20.5 11.2L13 13.4L10.3 20.8L4 2.5Z',
          fill: '#EE6B98',
          stroke: '#FFFFFF',
          'stroke-width': '1.8',
          'stroke-linejoin': 'round',
        }));

        const pill = document.createElement('div');
        pill.id = '__piniance_pilot_pill__';

        const head = svgEl('svg', { width: 20, height: 20, viewBox: '0 0 32 32' });
        head.style.borderRadius = '999px';
        head.style.background = '#1B222C';
        head.style.flexShrink = '0';
        head.appendChild(svgEl('circle', { cx: 16, cy: 16, r: 15, fill: '#1F2633', stroke: '#3EB4D4', 'stroke-width': '1.5' }));
        head.appendChild(svgEl('path', { d: 'M7 15C7 9 11 6 16 6C21 6 25 9 25 15V17H7V15Z', fill: '#2A3447' }));
        head.appendChild(svgEl('circle', { cx: 16, cy: 17.5, r: 7.5, fill: '#FFE0C8' }));
        head.appendChild(svgEl('rect', { x: 10, y: 15, width: 5, height: 4, rx: 1.4, fill: '#111', stroke: '#3EB4D4', 'stroke-width': '1' }));
        head.appendChild(svgEl('rect', { x: 17, y: 15, width: 5, height: 4, rx: 1.4, fill: '#111', stroke: '#3EB4D4', 'stroke-width': '1' }));
        head.appendChild(svgEl('line', { x1: 15, y1: 17, x2: 17, y2: 17, stroke: '#3EB4D4', 'stroke-width': '1' }));
        head.appendChild(svgEl('path', { d: 'M13.5 21.5Q16 23.4 18.5 21.5', stroke: '#EE6B98', 'stroke-width': '1.5', fill: 'none', 'stroke-linecap': 'round' }));

        const txt = document.createElement('span');
        txt.id = '__piniance_pilot_text__';

        pill.appendChild(head);
        pill.appendChild(txt);
        root.appendChild(arrow);
        root.appendChild(pill);
        document.documentElement.appendChild(root);
      }
      root.style.opacity = '1';
      root.style.transform = 'translate3d(' + ${Math.round(x)} + 'px, ' + ${Math.round(y)} + 'px, 0)';
      const txt = document.getElementById('__piniance_pilot_text__');
      if (txt) txt.textContent = ${safeStatus};
    })()`);
  }

  async moveAndClick(x, y, statusText) {
    await this.injectCursor(statusText, x, y);
    await sleep(560);
    await this.evalJS(`(() => {
      const r = document.createElement('div');
      r.className = '__piniance_ripple__';
      r.style.left = '${Math.round(x)}px';
      r.style.top = '${Math.round(y)}px';
      document.documentElement.appendChild(r);
      setTimeout(() => r.remove(), 600);
    })()`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(60);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(80);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async fadeCursor(finalText, delayMs = 2400) {
    await this.evalJS(`(() => {
      const txt = document.getElementById('__piniance_pilot_text__');
      if (txt) txt.textContent = ${JSON.stringify(finalText)};
      setTimeout(() => {
        const root = document.getElementById('__piniance_pilot_cursor__');
        if (root) root.style.opacity = '0';
      }, ${delayMs});
    })()`).catch(() => undefined);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // Ignore close errors
    }
  }
}

async function waitForPoint(cdp, finderFnSrc, timeoutMs = 9000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pt = await cdp.evalJS(`(${finderFnSrc})()`).catch(() => null);
    if (pt && typeof pt.x === 'number' && typeof pt.y === 'number' && pt.x > 0 && pt.y > 0) {
      return pt;
    }
    await sleep(350);
  }
  return null;
}

async function runYTMusicPlay(cdp, query) {
  const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
  await cdp.navigate(url);
  await cdp.injectCursor(`PiNiance · Mencari "${query}" di YT Music...`, 200, 120);
  await sleep(180);

  const pt = await waitForPoint(
    cdp,
    `() => {
      const selectors = [
        'ytmusic-card-shelf-renderer button[aria-label="Play"]',
        'ytmusic-card-shelf-renderer button[aria-label="Putar"]',
        'ytmusic-card-shelf-renderer ytmusic-play-button-renderer',
        'ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer ytmusic-play-button-renderer',
        'ytmusic-responsive-list-item-renderer ytmusic-play-button-renderer',
        'ytmusic-responsive-list-item-renderer a.yt-simple-endpoint[href*="watch"]'
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) continue;
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && r.top >= 0 && r.left >= 0) {
          const row = el.closest('ytmusic-card-shelf-renderer, ytmusic-responsive-list-item-renderer');
          const titleEl = row ? row.querySelector('.title a, a.yt-simple-endpoint, .title') : null;
          return {
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
            selector: sel,
            title: titleEl ? titleEl.textContent.trim() : ''
          };
        }
      }
      return null;
    }`,
    10000,
  );

  if (!pt) {
    await cdp.fadeCursor(`PiNiance · Hasil "${query}" belum ketemu`, 2500);
    return {
      ok: false,
      action: 'yt_music_play',
      message: `Halaman YT Music sudah dibuka untuk "${query}", tapi tombol Play belum muncul.`,
    };
  }

  const label = pt.title || query;
  await cdp.moveAndClick(pt.x, pt.y, `PiNiance · Memutar "${label}"...`);
  await sleep(1100);

  // Verify playback actually started; if still paused, trigger direct DOM click fallback
  const playing = await cdp
    .evalJS(`(() => {
      const v = document.querySelector('video');
      return Boolean(v && !v.paused && v.readyState >= 1);
    })()`)
    .catch(() => false);

  if (!playing && pt.selector) {
    await cdp
      .evalJS(`(() => {
        const el = document.querySelector(${JSON.stringify(pt.selector)});
        if (el) el.click();
      })()`)
      .catch(() => undefined);
    await sleep(900);
  }

  await cdp.fadeCursor(`PiNiance · Memutar "${label}" ✨`, 2600);
  return {
    ok: true,
    action: 'yt_music_play',
    title: label,
    message: `Siap Bos, "${label}" sudah kupilihkan dan diputar di YouTube Music!`,
  };
}

async function runYTMusicQueue(cdp, query) {
  const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
  await cdp.navigate(url);
  await cdp.injectCursor(`PiNiance · Mencari "${query}" untuk antrean...`, 200, 120);
  await sleep(180);

  const menuBtn = await waitForPoint(
    cdp,
    `() => {
      const selectors = [
        'ytmusic-card-shelf-renderer button[aria-label="Action menu"]',
        'ytmusic-card-shelf-renderer button[aria-label*="Menu"]',
        'ytmusic-card-shelf-renderer button[aria-label*="Tindakan"]',
        'ytmusic-card-shelf-renderer ytmusic-menu-renderer button',
        'ytmusic-responsive-list-item-renderer ytmusic-menu-renderer button',
        'ytmusic-responsive-list-item-renderer button[aria-label*="Action"]'
      ];
      for (const sel of selectors) {
        const btn = document.querySelector(sel);
        if (!btn) continue;
        btn.scrollIntoView({ behavior: 'instant', block: 'center' });
        const r = btn.getBoundingClientRect();
        if (r.width > 4 && r.height > 4 && r.top >= 0 && r.left >= 0) {
          const row = btn.closest('ytmusic-card-shelf-renderer, ytmusic-responsive-list-item-renderer');
          const titleEl = row ? row.querySelector('.title a, a.yt-simple-endpoint, .title') : null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: titleEl ? titleEl.textContent.trim() : '' };
        }
      }
      return null;
    }`,
    10000,
  );

  if (!menuBtn) {
    await cdp.fadeCursor(`PiNiance · Menu antrean "${query}" tidak ditemukan`, 2500);
    return {
      ok: false,
      action: 'yt_music_queue',
      message: `Tombol menu lagu "${query}" di YT Music belum ditemukan.`,
    };
  }

  const label = menuBtn.title || query;
  await cdp.moveAndClick(menuBtn.x, menuBtn.y, `PiNiance · Membuka menu "${label}"...`);
  await sleep(550);

  const queueItem = await waitForPoint(
    cdp,
    `() => {
      const items = Array.from(document.querySelectorAll('ytmusic-menu-service-item-renderer, tp-yt-paper-item'));
      const keywords = ['add to queue', 'play next', 'tambahkan ke antrean', 'putar berikutnya'];
      for (const kw of keywords) {
        for (const el of items) {
          const txt = (el.textContent || '').toLowerCase();
          if (txt.includes(kw)) {
            const r = el.getBoundingClientRect();
            if (r.width > 10 && r.height > 10 && r.top >= 0) {
              return { x: r.left + r.width / 2, y: r.top + r.height / 2, matched: el.textContent.trim() };
            }
          }
        }
      }
      return null;
    }`,
    5000,
  );

  if (!queueItem) {
    await cdp.fadeCursor(`PiNiance · Opsi antrean tidak muncul`, 2200);
    return {
      ok: false,
      action: 'yt_music_queue',
      message: `Menu lagu "${label}" kebuka, tapi opsi Add to Queue tidak muncul.`,
    };
  }

  await cdp.moveAndClick(queueItem.x, queueItem.y, `PiNiance · Antriin "${label}"...`);
  await sleep(450);
  await cdp.fadeCursor(`PiNiance · "${label}" masuk antrean! ✨`, 2500);
  return {
    ok: true,
    action: 'yt_music_queue',
    title: label,
    message: `Mantap Bos, "${label}" sudah masuk antrean berikutnya di YouTube Music!`,
  };
}

async function runYTMusicToggle(cdp) {
  await cdp.send('Page.bringToFront');
  await sleep(180);
  await cdp.injectCursor('PiNiance · Play/Pause YT Music...', 220, 140);
  await sleep(160);

  const btn = await waitForPoint(
    cdp,
    `() => {
      const el = document.querySelector('ytmusic-player-bar #play-pause-button');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`,
    4000,
  );

  if (btn) {
    await cdp.moveAndClick(btn.x, btn.y, 'PiNiance · Klik Play/Pause YT Music...');
    await sleep(450);
  } else {
    await cdp.evalJS(`(() => {
      const v = document.querySelector('video');
      if (v) { if (v.paused) v.play(); else v.pause(); }
    })()`).catch(() => undefined);
    await sleep(300);
  }

  const state = await cdp
    .evalJS(`(() => {
      const v = document.querySelector('video');
      const title = document.querySelector('ytmusic-player-bar .title')?.textContent?.trim() || '';
      return { paused: v ? v.paused : true, title };
    })()`)
    .catch(() => ({ paused: false, title: '' }));

  const label = state.title || 'YouTube Music';
  const statusText = state.paused ? `Paused: ${label}` : `Memutar: ${label}`;
  await cdp.fadeCursor(`PiNiance · ${statusText}`, 2200);
  return {
    ok: true,
    action: 'yt_music_toggle',
    paused: state.paused,
    title: label,
    message: state.paused ? `YouTube Music (${label}) sudah di-pause, Bos.` : `YouTube Music (${label}) lanjut diputar, Bos!`,
  };
}

async function runYouTubePlay(cdp, query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  await cdp.navigate(url);
  await cdp.injectCursor(`PiNiance · Mencari "${query}" di YouTube...`, 200, 120);
  await sleep(180);

  const pt = await waitForPoint(
    cdp,
    `() => {
      const el = document.querySelector('ytd-video-renderer a#video-title');
      if (!el) return null;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10 || r.top < 0) return null;
      return { x: r.left + Math.min(r.width / 2, 160), y: r.top + r.height / 2, title: (el.textContent || '').trim() };
    }`,
    10000,
  );

  if (!pt) {
    await cdp.fadeCursor(`PiNiance · Video "${query}" belum ketemu`, 2500);
    return { ok: false, action: 'youtube_play', message: `Hasil video "${query}" di YouTube belum muncul.` };
  }

  const label = pt.title || query;
  await cdp.moveAndClick(pt.x, pt.y, `PiNiance · Membuka "${label.slice(0, 42)}"...`);
  await sleep(600);
  await cdp.fadeCursor(`PiNiance · Memutar video Bos! ✨`, 2500);
  return {
    ok: true,
    action: 'youtube_play',
    title: label,
    message: `Video "${label}" sudah kubuka di Chrome PiNiance, Bos!`,
  };
}

async function main() {
  const [, , action = '', ...rest] = process.argv;
  const arg = rest.join(' ').trim();

  if (!action) {
    console.log(JSON.stringify({ ok: false, message: 'Usage: browser-pilot.mjs <action> <query_or_url>' }));
    process.exit(1);
  }

  if (action === 'smoke_test') {
    const chromePath = findChromeExecutable();
    console.log(JSON.stringify({ ok: Boolean(chromePath), chrome_path: chromePath, profile_dir: PROFILE_DIR, cdp_port: CDP_PORT }));
    process.exit(chromePath ? 0 : 1);
  }

  const targets = await ensureChromeReady();
  const hostHint =
    action.startsWith('yt_music')
      ? 'music.youtube.com'
      : action === 'youtube_play'
        ? 'www.youtube.com'
        : '';
  const target = await pickOrOpenTab(targets, hostHint, action === 'open_and_highlight' ? arg : 'about:blank');

  const cdp = new CDPClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    let result;
    if (action === 'yt_music_play') {
      result = await runYTMusicPlay(cdp, arg);
    } else if (action === 'yt_music_queue') {
      result = await runYTMusicQueue(cdp, arg);
    } else if (action === 'yt_music_toggle') {
      result = await runYTMusicToggle(cdp);
    } else if (action === 'youtube_play') {
      result = await runYouTubePlay(cdp, arg);
    } else if (action === 'open_and_highlight') {
      await cdp.navigate(arg);
      await cdp.injectCursor(`PiNiance · Membuka halaman untuk Bos!`, 280, 150);
      await cdp.fadeCursor(`PiNiance · Siap, Bos!`, 2500);
      result = { ok: true, action, message: `Halaman ${arg} sudah kubuka di Chrome PiNiance, Bos!` };
    } else {
      result = { ok: false, action, message: `Aksi browser_pilot tidak dikenali: ${action}` };
    }
    console.log(JSON.stringify(result));
  } finally {
    cdp.close();
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, message: String(err instanceof Error ? err.message : err) }));
  process.exit(1);
});
