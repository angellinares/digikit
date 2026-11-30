import { Application, Container, Graphics, Sprite, Text, Texture } from 'pixi.js';
import 'pixi.js/unsafe-eval';
import { markTokens, resolveMark } from '../app-icon';
import { bars, pointAt, waveform, type Board, type BoardCache, type Trace } from './about-board';
import { aboutBoard } from './board-layout';

type Pulse = { trace: Trace; distance: number; speed: number; delay: number; bright: boolean };

const BAR_X = [277, 290, 303, 316, 329, 342, 355];
const WAVE_SAMPLES = 32;

const cut = (svg: string, id: string) => svg.replace(new RegExp(`<g id="${id}"[\\s\\S]*?</g>`), '');
const RESIZE_DELAY = 150;
const WAVE_HOP = 0.28;
const FIRST_PULSE = 1.2;

/** A small seeded generator for the still frame, so the pulses are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const STILL_SEED = 0x1d171;

/** The chip alone: the SVG without its background, waveform and spectrum, rasterized at 1024 px. */
const chipSvg = (svg: string) =>
  cut(cut(cut(svg, 'dkm-background'), 'dkm-waveform'), 'dkm-spectrum').replace(
    '<svg ',
    '<svg width="1024" height="1024" ',
  );

/** Any CSS colour (including `color-mix()`), as a number Pixi parses: the browser paints it into one pixel. */
function toHex(value: string): number {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return 0xffffff;
  context.fillStyle = '#ffffff';
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r = 255, g = 255, b = 255] = context.getImageData(0, 0, 1, 1).data;
  return (r << 16) | (g << 8) | b;
}

async function chipTexture(svg: string, root: HTMLElement): Promise<Texture> {
  const url = URL.createObjectURL(new Blob([resolveMark(chipSvg(svg), markTokens(root))], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return Texture.from(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}

const appearanceKey = (root: HTMLElement) => `${root.dataset.theme}/${root.dataset.palette}`;

/** An Application initialised off-screen and the chip decoded for the palette it was made under. */
export type PreparedScene = { app: Application; chip: Promise<Texture>; key: string; destroy(): void };

/** Creates the Application and decodes the chip ahead of the screen; the canvas is not attached anywhere. */
export async function prepareAboutScene(deps: { root: HTMLElement; svg: string }): Promise<PreparedScene> {
  const chip = chipTexture(deps.svg, deps.root);
  chip.catch(() => {});
  const app = new Application();
  await app.init({
    preference: 'webgl',
    backgroundAlpha: 0,
    antialias: true,
    autoStart: false,
    autoDensity: true,
    resolution: Math.min(2, window.devicePixelRatio),
    width: Math.max(1, document.documentElement.clientWidth),
    height: Math.max(1, document.documentElement.clientHeight),
  });
  return {
    app,
    chip,
    key: appearanceKey(deps.root),
    destroy: () => app.destroy({ removeView: true }, { children: true }),
  };
}

export async function mountAboutScene(
  host: HTMLElement,
  deps: {
    root: HTMLElement;
    svg: string;
    reducedMotion: boolean;
    cache?: BoardCache;
    /** A scene prepared on hover; adopted instead of creating an Application. */
    prepared?: PreparedScene;
    /**
     * One deterministic frame for screenshots: `t` is the scene time in seconds (waveform, bars), `wave` the
     * board-wide pulse phase (0 to 1 of the wave sweep, -1 for none). The ticker does not run and nothing fades in.
     */
    still?: { t: number; wave: number };
  },
): Promise<{ destroy(): void }> {
  let disposed = false;
  const random = deps.still ? seeded(STILL_SEED) : Math.random;
  const range = (low: number, high: number) => low + random() * (high - low);
  let release: (() => void) | undefined;
  const prepared = deps.prepared;
  // A chip decoded under another palette is decoded again. Decoding needs no renderer, so it overlaps the init.
  let early: Promise<Texture> | undefined =
    prepared && prepared.key === appearanceKey(deps.root) ? prepared.chip : chipTexture(deps.svg, deps.root);
  early.catch(() => {});
  const app = prepared?.app ?? new Application();
  if (prepared) {
    app.renderer.resize(Math.max(1, host.clientWidth), Math.max(1, host.clientHeight));
  } else {
    await app.init({
      preference: 'webgl',
      backgroundAlpha: 0,
      antialias: true,
      autoStart: false,
      autoDensity: true,
      resolution: Math.min(2, window.devicePixelRatio),
      width: Math.max(1, host.clientWidth),
      height: Math.max(1, host.clientHeight),
    });
  }
  if (disposed) {
    app.destroy({ removeView: true }, { children: true });
    return { destroy() {} };
  }

  const grid = new Graphics();
  const glow = new Container();
  glow.blendMode = 'add';
  const glowCircles = [new Graphics(), new Graphics(), new Graphics()];
  glow.addChild(...glowCircles);
  // Bottom copper floats below the top one: its own container, moved less by the parallax.
  const bottomLayer = new Container();
  const bottomGraphic = new Graphics();
  const bottomPulse = new Graphics();
  bottomPulse.blendMode = 'add';
  bottomLayer.addChild(bottomGraphic, bottomPulse);
  const traceLayer = new Container();
  const traceGraphic = new Graphics();
  const silkLayer = new Container();
  traceLayer.addChild(traceGraphic, silkLayer);
  const pulseGraphic = new Graphics();
  pulseGraphic.blendMode = 'add';
  const chipLayer = new Container();
  const chipSprite = new Sprite();
  const waveGraphic = new Graphics();
  const barGraphic = new Graphics();
  chipLayer.addChild(chipSprite, waveGraphic, barGraphic);
  app.stage.addChild(grid, glow, bottomLayer, traceLayer, pulseGraphic, chipLayer);
  host.append(app.canvas);

  const css = () => {
    const style = getComputedStyle(deps.root);
    const read = (name: string) => toHex(style.getPropertyValue(name).trim());
    return {
      line: read('--line'),
      trace: read('--mark-line'),
      glow: read('--mark-glow'),
      core: read('--mark-accent-1'),
      accent: read('--mark-accent-2'),
      hole: toHex(`color-mix(in srgb, ${style.getPropertyValue('--ground').trim() || '#000'} 85%, black)`),
    };
  };
  let palette = css();
  let layout: { width: number; height: number; x: number; y: number; scale: number };
  let pcb: Board = {
    traces: [],
    vias: [],
    pads: [],
    parts: [],
    holes: [],
    labels: [],
    pitch: 8,
    origin: { x: 0, y: 0 },
  };
  let weights: number[] = [];
  let maxHops = 1;
  let wave = -1;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let pulses: Pulse[] = [];
  let time = 0;
  let nextBoard = FIRST_PULSE;
  const target = { x: 0, y: 0 };
  const current = { x: 0, y: 0 };

  function place() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const scale = (0.38 * Math.min(width, height)) / 512;
    const x = width / 2;
    const y = height * 0.42;
    layout = { width, height, x, y, scale };
    chipLayer.scale.set(scale);
  }

  /** The routed board for the current size; the text block under the chip is kept clear. */
  function route() {
    const { width, height } = layout;
    pcb = aboutBoard(width, height, deps.cache);
    let total = 0;
    weights = pcb.traces.map((trace) => {
      total += trace.length / trace.hops;
      return total;
    });
    for (const old of silkLayer.removeChildren()) old.destroy();
    const size = Math.max(7, Math.min(10, pcb.pitch * 0.85));
    for (const label of pcb.labels) {
      const text = new Text({
        text: label.text,
        style: { fontFamily: 'ui-monospace, monospace', fontSize: size, fill: 0xffffff },
      });
      text.position.set(label.x, label.y);
      silkLayer.addChild(text);
    }
    maxHops = pcb.traces.reduce((m, trace) => Math.max(m, trace.hops), 1);
  }

  const chipBase = () => ({ x: layout.x - 256 * layout.scale, y: layout.y - 256 * layout.scale });

  function drawStatic() {
    const { width, height, x, y } = layout;
    grid.clear();
    for (let gx = 0; gx <= width; gx += 24) grid.moveTo(gx, 0).lineTo(gx, height);
    for (let gy = 0; gy <= height; gy += 24) grid.moveTo(0, gy).lineTo(width, gy);
    grid.stroke({ color: palette.line, width: 1, alpha: 0.35 });
    const radius = Math.min(width, height);
    [0.5, 0.33, 0.2].forEach((fraction, i) => {
      glowCircles[i]!.clear()
        .circle(x, y, radius * fraction)
        .fill({ color: palette.glow, alpha: 0.06 });
    });
    traceGraphic.clear();
    bottomGraphic.clear();
    traceGraphic.roundRect(8, 8, width - 16, height - 16, 14).stroke({ color: palette.trace, width: 1.5, alpha: 0.3 });
    // Bottom layer first, dimmer and thinner; the top layer over it. Everything dims away from the chip.
    for (const layer of [1, 0] as const) {
      for (const trace of pcb.traces) {
        if (trace.layer !== layer) continue;
        const [first, ...rest] = trace.points;
        const last = trace.points[trace.points.length - 1]!;
        const k = fade((first!.x + last.x) / 2, (first!.y + last.y) / 2);
        const target = layer === 1 ? bottomGraphic : traceGraphic;
        target.moveTo(first!.x, first!.y);
        for (const p of rest) target.lineTo(p.x, p.y);
        target.stroke({
          color: palette.trace,
          width: trace.width * (layer === 1 ? 0.8 : 1),
          alpha: (layer === 1 ? 0.28 : 0.45) * k,
          join: 'round',
          cap: 'round',
        });
      }
    }
    for (const via of pcb.vias) {
      const k = fade(via.x, via.y);
      traceGraphic.circle(via.x, via.y, via.r).stroke({ color: palette.trace, width: 1.4, alpha: 0.7 * k });
      traceGraphic.circle(via.x, via.y, via.r * 0.45).fill({ color: palette.hole });
    }
    for (const r of [...pcb.pads, ...pcb.parts.flatMap((part) => part.pads)]) {
      traceGraphic
        .rect(r.x, r.y, r.w, r.h)
        .fill({ color: palette.accent, alpha: 0.65 * fade(r.x + r.w / 2, r.y + r.h / 2) });
    }
    for (const part of pcb.parts) {
      const o = part.outline;
      traceGraphic
        .roundRect(o.x, o.y, o.w, o.h, Math.min(3, o.h / 3))
        .stroke({ color: palette.trace, width: 1, alpha: 0.25 * fade(o.x + o.w / 2, o.y + o.h / 2) });
    }
    for (const hole of pcb.holes) {
      const k = fade(hole.x, hole.y);
      traceGraphic.circle(hole.x, hole.y, hole.r * 1.7).stroke({ color: palette.trace, width: 2, alpha: 0.5 * k });
      traceGraphic.circle(hole.x, hole.y, hole.r).fill({ color: palette.hole });
      traceGraphic.circle(hole.x, hole.y, hole.r).stroke({ color: palette.trace, width: 1, alpha: 0.4 * k });
    }
    pcb.labels.forEach((label, i) => {
      const text = silkLayer.children[i];
      if (!text) return;
      text.tint = palette.trace;
      text.alpha = 0.25 * fade(label.x, label.y);
    });
  }

  /** 1 near the chip, easing down to 0.4 at the farthest corner. */
  function fade(x: number, y: number): number {
    const { width, height, x: cx, y: cy } = layout;
    const near = 0.35 * Math.min(width, height);
    const far = Math.max(
      Math.hypot(cx, cy),
      Math.hypot(width - cx, cy),
      Math.hypot(cx, height - cy),
      Math.hypot(width - cx, height - cy),
    );
    const u = Math.min(1, Math.max(0, (Math.hypot(x - cx, y - cy) - near) / Math.max(1, far - near)));
    return 1 - 0.6 * u * u * (3 - 2 * u);
  }

  /** A random trace, favouring those near the chip (few hops). */
  function pick(): Trace {
    const total = weights[weights.length - 1] ?? 0;
    const r = random() * total;
    let low = 0;
    let high = weights.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (weights[mid]! < r) low = mid + 1;
      else high = mid;
    }
    return pcb.traces[low]!;
  }

  function spawn(bright: boolean, delay: number, trace?: Trace) {
    if (pcb.traces.length === 0) return;
    pulses.push({
      trace: trace ?? pick(),
      distance: 0,
      speed: bright ? range(70, 90) : range(35, 60),
      delay,
      bright,
    });
  }

  function drawPulses() {
    pulseGraphic.clear();
    bottomPulse.clear();
    if (wave >= 0) {
      for (const trace of pcb.traces) {
        const x = (wave - trace.hops * WAVE_HOP) / 0.45;
        const level = Math.exp(-x * x);
        if (level < 0.04) continue;
        const [first, ...rest] = trace.points;
        const target = trace.layer === 1 ? bottomPulse : pulseGraphic;
        target.moveTo(first!.x, first!.y);
        for (const p of rest) target.lineTo(p.x, p.y);
        target.stroke({
          color: palette.core,
          width: trace.width * (trace.layer === 1 ? 0.8 : 1) + 1,
          // The bottom layer stays visibly behind the top one while the wave passes.
          alpha: (trace.layer === 1 ? 0.35 : 0.7) * level,
          join: 'round',
          cap: 'round',
        });
      }
    }
    for (const pulse of pulses) {
      if (pulse.delay > 0) continue;
      const f = pulse.distance / pulse.trace.length;
      const fadeIn = Math.min(f / 0.1, 1) * Math.min((1 - f) / 0.15, 1);
      const p = pointAt(pulse.trace, pulse.distance);
      const k = pulse.bright ? 1.4 : 1;
      const target = pulse.trace.layer === 1 ? bottomPulse : pulseGraphic;
      target.circle(p.x, p.y, 7 * k).fill({ color: palette.glow, alpha: 0.25 * fadeIn * k * fade(p.x, p.y) });
      target.circle(p.x, p.y, 2.5 * k).fill({ color: palette.core, alpha: fadeIn });
    }
  }

  function drawChip(t: number) {
    const wave = waveform(t, WAVE_SAMPLES);
    waveGraphic.clear();
    wave.forEach((offset, i) => {
      const px = 139 + (112 * i) / (WAVE_SAMPLES - 1);
      if (i === 0) waveGraphic.moveTo(px, 184 + offset);
      else waveGraphic.lineTo(px, 184 + offset);
    });
    waveGraphic.stroke({ color: palette.accent, width: 3.5, cap: 'round', join: 'round' });
    barGraphic.clear();
    bars(t).forEach((h, i) => barGraphic.rect(BAR_X[i]!, 372 - h, 5, h));
    barGraphic.fill({ color: palette.accent, alpha: 0.7 });
  }

  function applyParallax() {
    const base = chipBase();
    grid.position.set(current.x * 3, current.y * 3);
    glow.position.set(current.x * 5, current.y * 5);
    bottomLayer.position.set(current.x * 4, current.y * 4);
    traceLayer.position.set(current.x * 7, current.y * 7);
    pulseGraphic.position.set(current.x * 7, current.y * 7);
    chipLayer.position.set(base.x + current.x * 11, base.y + current.y * 11);
  }

  function step(seconds: number) {
    time += seconds;
    const ease = 1 - Math.pow(1 - 0.06, seconds * 60);
    current.x += (target.x - current.x) * ease;
    current.y += (target.y - current.y) * ease;
    applyParallax();
    for (const pulse of pulses) {
      if (pulse.delay > 0) pulse.delay -= seconds;
      else pulse.distance += pulse.speed * seconds;
    }
    const ended = pulses.filter((p) => p.distance >= p.trace.length);
    pulses = pulses.filter((p) => p.distance < p.trace.length);
    for (const pulse of ended) if (!pulse.bright) spawn(false, range(0.2, 2));
    nextBoard -= seconds;
    if (nextBoard <= 0) {
      nextBoard = range(8, 15);
      wave = 0;
    }
    if (wave >= 0) {
      wave += seconds;
      if (wave > maxHops * WAVE_HOP + 2) wave = -1;
    }
    drawPulses();
    drawChip(time);
  }

  let textureVersion = 0;
  async function loadChip() {
    const version = ++textureVersion;
    try {
      const texture = await (early ?? chipTexture(deps.svg, deps.root));
      early = undefined;
      if (disposed || version !== textureVersion) return;
      chipSprite.texture = texture;
      chipSprite.width = 512;
      chipSprite.height = 512;
      if (deps.reducedMotion) app.render();
    } catch {
      // the chip stays blank; the traces and the signal still run
    }
  }

  place();
  route();
  drawStatic();
  applyParallax();
  drawChip(0);
  await loadChip();
  if (disposed) {
    app.destroy({ removeView: true }, { children: true });
    return { destroy() {} };
  }

  if (deps.still) {
    const { t, wave: phase } = deps.still;
    time = t;
    for (let i = 0; i < 6; i++) spawn(false, 0);
    // Pulses sit part-way along their traces, as they would mid-run.
    for (const pulse of pulses) pulse.distance = random() * pulse.trace.length * 0.8;
    wave = phase < 0 ? -1 : phase * (maxHops * WAVE_HOP + 2);
    drawPulses();
    drawChip(t);
    app.render();
    host.dataset.ready = '1';
    release = () => {
      app.destroy({ removeView: true }, { children: true });
    };
    return {
      destroy() {
        if (disposed) return;
        disposed = true;
        release?.();
      },
    };
  }

  const resize = new ResizeObserver(() => {
    app.renderer.resize(Math.max(1, host.clientWidth), Math.max(1, host.clientHeight));
    place();
    applyParallax();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      route();
      pulses = [];
      wave = -1;
      drawStatic();
      if (deps.reducedMotion) {
        drawChip(0);
        app.render();
      }
    }, RESIZE_DELAY);
  });
  resize.observe(host);
  const theme = new MutationObserver(() => {
    palette = css();
    drawStatic();
    drawChip(deps.reducedMotion ? 0 : time);
    void loadChip();
    if (deps.reducedMotion) app.render();
  });
  theme.observe(deps.root, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });

  if (deps.reducedMotion) {
    app.render();
    release = () => {
      clearTimeout(resizeTimer);
      theme.disconnect();
      resize.disconnect();
      app.destroy({ removeView: true }, { children: true });
    };
    return {
      destroy() {
        if (disposed) return;
        disposed = true;
        release?.();
      },
    };
  }

  const onMove = (event: PointerEvent) => {
    const rect = host.getBoundingClientRect();
    const norm = (value: number) => Math.max(-1, Math.min(1, value * 2));
    target.x = norm((event.clientX - rect.left) / Math.max(1, rect.width) - 0.5);
    target.y = norm((event.clientY - rect.top) / Math.max(1, rect.height) - 0.5);
  };
  const onLeave = () => {
    target.x = 0;
    target.y = 0;
  };
  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerleave', onLeave);
  const onVisibility = () => {
    if (document.hidden) app.ticker.stop();
    else app.ticker.start();
  };
  document.addEventListener('visibilitychange', onVisibility);
  for (let i = 0; i < 6; i++) spawn(false, i * 0.6);
  app.ticker.maxFPS = 30;
  app.ticker.add((ticker) => {
    step(Math.min(ticker.deltaMS, 100) / 1000);
    app.render();
  });
  if (!document.hidden) app.ticker.start();

  release = () => {
    host.removeEventListener('pointermove', onMove);
    host.removeEventListener('pointerleave', onLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    clearTimeout(resizeTimer);
    theme.disconnect();
    resize.disconnect();
    app.ticker.stop();
    app.destroy({ removeView: true }, { children: true });
  };
  return {
    destroy() {
      if (disposed) return;
      disposed = true;
      release?.();
    },
  };
}
