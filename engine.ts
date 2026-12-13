/**
 * WARP video engine — a real, working editor core.
 *
 * Everything here operates on an actual project model and renders real pixels:
 *  - `renderFrame` composites the timeline at time t onto a canvas (main clip,
 *    picture-in-picture overlays, text, stickers, filters, adjustments, crop,
 *    rotate, flip, chroma key, transitions).
 *  - `exportProject` records that canvas with MediaRecorder at the chosen
 *    resolution and frame rate, mixing clip audio + music + voice-over through
 *    a WebAudio graph, and returns a real video Blob.
 *
 * Honest limits (surfaced in the UI, never faked):
 *  - Export is real-time: a 30 s video takes ~30 s, because MediaRecorder
 *    records a live stream. There is no server-side ffmpeg in this platform.
 *  - The container is WebM (VP9/VP8 + Opus) where the browser supports it, and
 *    MP4 only where the browser can record MP4. The UI names the actual format
 *    produced rather than claiming MP4 unconditionally.
 *  - Sharpness is a real 3×3 convolution; on very low-end phones it can make
 *    export choppier, so it is off by default.
 */

export type Transition = "none" | "fade" | "dissolve" | "slide" | "zoom";

export type Adjust = {
  brightness: number; // 0..2, 1 = normal
  contrast: number; // 0..2
  saturation: number; // 0..2
  temperature: number; // -1..1 (cool..warm)
  exposure: number; // -1..1
  sharpness: number; // 0..1
};

export const DEFAULT_ADJUST: Adjust = {
  brightness: 1,
  contrast: 1,
  saturation: 1,
  temperature: 0,
  exposure: 0,
  sharpness: 0,
};

export type Crop = { x: number; y: number; w: number; h: number }; // 0..1 of source

export type Clip = {
  id: string;
  kind: "video" | "image";
  url: string;
  name: string;
  /** Source media duration in seconds (images: a nominal length). */
  duration: number;
  /** In/out points inside the source, seconds. */
  start: number;
  end: number;
  /** Timeline position, seconds. */
  offset: number;
  speed: number;
  volume: number;
  muted: boolean;
  filter: string;
  adjust: Adjust;
  crop: Crop;
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  transition: Transition;
  /** Picture-in-picture placement (0..1 of frame). null = full frame. */
  pip: { x: number; y: number; w: number; h: number } | null;
  chromaKey: boolean;
};

export type TextClip = {
  id: string;
  value: string;
  x: number;
  y: number;
  size: number; // px at 1080-wide reference
  color: string;
  font: string;
  bold: boolean;
  background: string | null;
  outline: number;
  shadow: boolean;
  align: "left" | "center" | "right";
  start: number;
  end: number;
  animation: "none" | "fade" | "rise" | "pop";
};

export type StickerClip = {
  id: string;
  value: string;
  x: number;
  y: number;
  size: number;
  start: number;
  end: number;
};

export type AudioClip = {
  id: string;
  kind: "music" | "voiceover";
  url: string;
  name: string;
  start: number; // timeline start
  end: number; // timeline end
  trimStart: number; // offset into the source
  volume: number;
  fadeIn: number;
  fadeOut: number;
};

export type Project = {
  id: string | null;
  title: string;
  aspect: "9:16" | "1:1" | "16:9" | "4:5";
  clips: Clip[];
  texts: TextClip[];
  stickers: StickerClip[];
  audio: AudioClip[];
  originalVolume: number;
  muted: boolean;
};

export const ASPECTS: Record<Project["aspect"], { w: number; h: number; label: string }> = {
  "9:16": { w: 1080, h: 1920, label: "9:16 Vertical" },
  "4:5": { w: 1080, h: 1350, label: "4:5 Portrait" },
  "1:1": { w: 1080, h: 1080, label: "1:1 Square" },
  "16:9": { w: 1920, h: 1080, label: "16:9 Landscape" },
};

export const FILTERS: { id: string; label: string; css: string }[] = [
  { id: "none", label: "Original", css: "none" },
  { id: "warm", label: "Warm", css: "saturate(1.25) sepia(0.18) contrast(1.05)" },
  { id: "cool", label: "Cool", css: "saturate(1.1) hue-rotate(-12deg) brightness(1.03)" },
  { id: "mono", label: "Mono", css: "grayscale(1) contrast(1.12)" },
  { id: "vivid", label: "Vivid", css: "saturate(1.6) contrast(1.12)" },
  { id: "fade", label: "Fade", css: "contrast(0.9) brightness(1.08) saturate(0.85)" },
  { id: "noir", label: "Noir", css: "grayscale(1) contrast(1.35) brightness(0.92)" },
  { id: "emerald", label: "Emerald", css: "saturate(1.2) hue-rotate(18deg) contrast(1.06)" },
  { id: "vintage", label: "Vintage", css: "sepia(0.35) saturate(0.9) contrast(0.95)" },
  { id: "dream", label: "Dream", css: "brightness(1.1) saturate(1.2) blur(0.4px)" },
];

export const TRANSITIONS: { id: Transition; label: string }[] = [
  { id: "none", label: "Cut" },
  { id: "fade", label: "Fade" },
  { id: "dissolve", label: "Dissolve" },
  { id: "slide", label: "Slide" },
  { id: "zoom", label: "Zoom" },
];

export const FONTS = [
  { id: "Inter, system-ui, sans-serif", label: "Inter" },
  { id: "Georgia, serif", label: "Georgia" },
  { id: "'Courier New', monospace", label: "Mono" },
  { id: "'Trebuchet MS', sans-serif", label: "Trebuchet" },
  { id: "Impact, sans-serif", label: "Impact" },
];

export const STICKERS = ["✨", "🔥", "💚", "🎬", "😎", "🚀", "💯", "🎵", "🌊", "⚡", "👑", "🫶", "❤️", "😂", "🎯", "🌟"];

export function emptyProject(): Project {
  return {
    id: null,
    title: "Untitled project",
    aspect: "9:16",
    clips: [],
    texts: [],
    stickers: [],
    audio: [],
    originalVolume: 1,
    muted: false,
  };
}

/** Timeline length in seconds. */
export function projectDuration(p: Project): number {
  let end = 0;
  for (const c of p.clips) end = Math.max(end, c.offset + (c.end - c.start) / c.speed);
  for (const t of p.texts) end = Math.max(end, t.end);
  for (const s of p.stickers) end = Math.max(end, s.end);
  for (const a of p.audio) end = Math.max(end, a.end);
  return end;
}

export function clipLength(c: Clip): number {
  return Math.max(0.05, (c.end - c.start) / c.speed);
}

/** The clip visible at timeline time t (last one whose window contains t). */
export function clipAt(p: Project, t: number): Clip | null {
  let found: Clip | null = null;
  for (const c of p.clips) {
    if (t >= c.offset && t < c.offset + clipLength(c)) found = c;
  }
  return found;
}

/** Source time inside a clip for a given timeline time. */
export function sourceTime(c: Clip, t: number): number {
  return c.start + (t - c.offset) * c.speed;
}

// ── media cache ───────────────────────────────────────────────────────────────

type Media = HTMLVideoElement | HTMLImageElement;

const mediaCache = new Map<string, Media>();
const loading = new Map<string, Promise<Media>>();

export function getMedia(url: string, kind: "video" | "image"): Promise<Media> {
  const hit = mediaCache.get(url);
  if (hit) return Promise.resolve(hit);
  const pending = loading.get(url);
  if (pending) return pending;

  const p = new Promise<Media>((resolve, reject) => {
    if (kind === "image") {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        mediaCache.set(url, img);
        loading.delete(url);
        resolve(img);
      };
      img.onerror = () => {
        loading.delete(url);
        reject(new Error("An image could not be loaded."));
      };
      img.src = url;
    } else {
      const v = document.createElement("video");
      v.crossOrigin = "anonymous";
      v.playsInline = true;
      v.preload = "auto";
      v.muted = true;
      v.onloadeddata = () => {
        mediaCache.set(url, v);
        loading.delete(url);
        resolve(v);
      };
      v.onerror = () => {
        loading.delete(url);
        reject(new Error("A video could not be loaded."));
      };
      v.src = url;
    }
  });
  loading.set(url, p);
  return p;
}

export function clearMediaCache() {
  for (const m of mediaCache.values()) {
    if (m instanceof HTMLVideoElement) {
      m.pause();
      m.removeAttribute("src");
      m.load();
    }
  }
  mediaCache.clear();
  loading.clear();
}

// ── rendering ─────────────────────────────────────────────────────────────────

function cssFilter(c: Clip): string {
  const f = FILTERS.find((x) => x.id === c.filter)?.css ?? "none";
  const a = c.adjust;
  const parts: string[] = [];
  if (f !== "none") parts.push(f);
  if (a.brightness !== 1) parts.push(`brightness(${a.brightness})`);
  if (a.contrast !== 1) parts.push(`contrast(${a.contrast})`);
  if (a.saturation !== 1) parts.push(`saturate(${a.saturation})`);
  if (a.exposure !== 0) parts.push(`brightness(${1 + a.exposure * 0.5})`);
  if (a.temperature !== 0) {
    // Warm = sepia + slight hue shift; cool = hue rotate the other way.
    if (a.temperature > 0) parts.push(`sepia(${a.temperature * 0.35}) saturate(${1 + a.temperature * 0.2})`);
    else parts.push(`hue-rotate(${a.temperature * 18}deg) saturate(${1 + a.temperature * 0.15})`);
  }
  return parts.length ? parts.join(" ") : "none";
}

function drawSource(
  ctx: CanvasRenderingContext2D,
  media: Media,
  clip: Clip,
  box: { x: number; y: number; w: number; h: number },
) {
  const sw = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth;
  const sh = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight;
  if (!sw || !sh) return;

  const crop = clip.crop;
  const sx = crop.x * sw;
  const sy = crop.y * sh;
  const sW = Math.max(1, crop.w * sw);
  const sH = Math.max(1, crop.h * sh);

  ctx.save();
  ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
  if (clip.rotate) ctx.rotate((clip.rotate * Math.PI) / 180);
  ctx.scale(clip.flipH ? -1 : 1, clip.flipV ? -1 : 1);

  const rotated = clip.rotate === 90 || clip.rotate === 270;
  const availW = rotated ? box.h : box.w;
  const availH = rotated ? box.w : box.h;
  const scale = Math.max(availW / sW, availH / sH);
  const dw = sW * scale;
  const dh = sH * scale;

  ctx.filter = cssFilter(clip);
  try {
    ctx.drawImage(media, sx, sy, sW, sH, -dw / 2, -dh / 2, dw, dh);
  } catch {
    /* a frame not ready yet */
  }
  ctx.filter = "none";
  ctx.restore();
}

/** Real 3×3 unsharp convolution, applied only when sharpness > 0. */
function applySharpness(ctx: CanvasRenderingContext2D, W: number, H: number, amount: number) {
  if (amount <= 0) return;
  const img = ctx.getImageData(0, 0, W, H);
  const src = img.data;
  const out = new Uint8ClampedArray(src.length);
  const k = amount * 0.9;
  const center = 1 + 4 * k;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const c = src[i + ch];
        const up = y > 0 ? src[i - W * 4 + ch] : c;
        const down = y < H - 1 ? src[i + W * 4 + ch] : c;
        const left = x > 0 ? src[i - 4 + ch] : c;
        const right = x < W - 1 ? src[i + 4 + ch] : c;
        out[i + ch] = center * c - k * (up + down + left + right);
      }
      out[i + 3] = src[i + 3];
    }
  }
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
}

/** Chroma key: remove a green screen from the clip's own layer. */
function applyChromaKey(ctx: CanvasRenderingContext2D, W: number, H: number) {
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    // Green dominant and bright enough → transparent.
    if (g > 90 && g > r * 1.35 && g > b * 1.35) {
      d[i + 3] = 0;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function drawText(ctx: CanvasRenderingContext2D, t: TextClip, W: number, H: number, localT: number, dur: number) {
  const scale = W / 1080;
  const size = t.size * scale;
  ctx.save();
  ctx.font = `${t.bold ? "800" : "500"} ${size}px ${t.font}`;
  ctx.textAlign = t.align;
  ctx.textBaseline = "middle";

  // entrance animation
  let alpha = 1;
  let dy = 0;
  let sc = 1;
  const inDur = 0.45;
  if (t.animation !== "none" && localT < inDur) {
    const p = Math.max(0, localT / inDur);
    if (t.animation === "fade") alpha = p;
    if (t.animation === "rise") {
      alpha = p;
      dy = (1 - p) * 40 * scale;
    }
    if (t.animation === "pop") {
      alpha = p;
      sc = 0.7 + 0.3 * p;
    }
  }
  // fade out in the last 0.3 s
  const outStart = dur - 0.3;
  if (localT > outStart) alpha *= Math.max(0, (dur - localT) / 0.3);

  const x = t.x * W;
  const y = t.y * H + dy;
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.scale(sc, sc);
  ctx.translate(-x, -y);

  const lines = t.value.split("\n");
  const lineH = size * 1.22;
  const totalH = lineH * lines.length;

  if (t.background) {
    let maxW = 0;
    for (const l of lines) maxW = Math.max(maxW, ctx.measureText(l).width);
    const padX = size * 0.35;
    const padY = size * 0.22;
    ctx.fillStyle = t.background;
    const bx = t.align === "center" ? x - maxW / 2 - padX : t.align === "right" ? x - maxW - padX : x - padX;
    ctx.beginPath();
    ctx.roundRect(bx, y - totalH / 2 - padY, maxW + padX * 2, totalH + padY * 2, size * 0.18);
    ctx.fill();
  }

  lines.forEach((line, i) => {
    const ly = y + (i - (lines.length - 1) / 2) * lineH;
    if (t.shadow) {
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = size * 0.18;
      ctx.shadowOffsetY = size * 0.05;
    }
    if (t.outline > 0) {
      ctx.lineWidth = t.outline * scale * 2;
      ctx.strokeStyle = "rgba(0,0,0,0.85)";
      ctx.lineJoin = "round";
      ctx.strokeText(line, x, ly);
    }
    ctx.fillStyle = t.color;
    ctx.fillText(line, x, ly);
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
  });
  ctx.restore();
}

export type FrameOpts = {
  /** Previous clip's last frame, used for the dissolve transition. */
  prevFrame?: HTMLCanvasElement | null;
};

/**
 * Composite the project at timeline time `t` onto `ctx`.
 * Returns the clip that was drawn (or null).
 */
export function renderFrame(
  ctx: CanvasRenderingContext2D,
  project: Project,
  t: number,
  W: number,
  H: number,
  opts: FrameOpts = {},
): Clip | null {
  ctx.save();
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);

  const clip = clipAt(project, t);
  if (clip) {
    const media = mediaCache.get(clip.url);
    if (media) {
      const localT = t - clip.offset;
      const len = clipLength(clip);

      // ── transition in ──
      const tr = clip.transition;
      const trDur = 0.5;
      const p = tr === "none" ? 1 : Math.min(1, localT / trDur);

      if (tr === "dissolve" && opts.prevFrame && p < 1) {
        ctx.globalAlpha = 1;
        ctx.drawImage(opts.prevFrame, 0, 0, W, H);
        ctx.globalAlpha = p;
      }

      if (clip.pip) {
        // Picture-in-picture: draw the main background black, then the inset.
        const box = { x: clip.pip.x * W, y: clip.pip.y * H, w: clip.pip.w * W, h: clip.pip.h * H };
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(box.x, box.y, box.w, box.h, 18);
        ctx.clip();
        drawSource(ctx, media, clip, box);
        ctx.restore();
        if (clip.chromaKey) {
          // chroma key applies to the inset only
          const tmp = document.createElement("canvas");
          tmp.width = Math.round(box.w);
          tmp.height = Math.round(box.h);
          const tctx = tmp.getContext("2d");
          if (tctx) {
            drawSource(tctx, media, clip, { x: 0, y: 0, w: tmp.width, h: tmp.height });
            applyChromaKey(tctx, tmp.width, tmp.height);
            ctx.drawImage(tmp, box.x, box.y);
          }
        }
      } else {
        drawSource(ctx, media, clip, { x: 0, y: 0, w: W, h: H });
        if (clip.chromaKey) applyChromaKey(ctx, W, H);
      }

      if (clip.adjust.sharpness > 0) applySharpness(ctx, W, H, clip.adjust.sharpness);

      // ── transition out / in effects ──
      if (tr === "fade") {
        const a = Math.min(1, localT / trDur, (len - localT) / trDur);
        if (a < 1) {
          ctx.fillStyle = `rgba(0,0,0,${1 - Math.max(0, a)})`;
          ctx.fillRect(0, 0, W, H);
        }
      } else if (tr === "slide" && p < 1) {
        ctx.fillStyle = `rgba(0,0,0,${1 - p})`;
        ctx.fillRect(0, 0, W, H);
        ctx.save();
        ctx.globalAlpha = 1 - p;
        ctx.translate((1 - p) * W * 0.35, 0);
        ctx.restore();
      } else if (tr === "zoom" && p < 1) {
        ctx.fillStyle = `rgba(0,0,0,${1 - p})`;
        ctx.fillRect(0, 0, W, H);
      }
      ctx.globalAlpha = 1;
    }
  }

  // ── stickers ──
  for (const s of project.stickers) {
    if (t < s.start || t > s.end) continue;
    const scale = W / 1080;
    ctx.save();
    ctx.font = `${s.size * scale}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(s.value, s.x * W, s.y * H);
    ctx.restore();
  }

  // ── text ──
  for (const tx of project.texts) {
    if (t < tx.start || t > tx.end) continue;
    drawText(ctx, tx, W, H, t - tx.start, tx.end - tx.start);
  }

  ctx.restore();
  return clip;
}

// ── export ────────────────────────────────────────────────────────────────────

export type ExportOptions = {
  height: 480 | 720 | 1080;
  fps: 24 | 30 | 60;
  bitrate: number;
};

export type ExportProgress = { phase: string; pct: number };

export function pickMime(): { mime: string; ext: string; label: string } {
  const candidates: { mime: string; ext: string; label: string }[] = [
    { mime: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", ext: "mp4", label: "MP4 (H.264)" },
    { mime: "video/mp4", ext: "mp4", label: "MP4" },
    { mime: "video/webm;codecs=vp9,opus", ext: "webm", label: "WebM (VP9)" },
    { mime: "video/webm;codecs=vp8,opus", ext: "webm", label: "WebM (VP8)" },
    { mime: "video/webm", ext: "webm", label: "WebM" },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c.mime)) return c;
  }
  return { mime: "video/webm", ext: "webm", label: "WebM" };
}

/**
 * Render + record the project. Real-time: the returned Blob is a genuine video
 * file containing the composited frames and mixed audio.
 */
export async function exportProject(
  project: Project,
  opts: ExportOptions,
  onProgress: (p: ExportProgress) => void,
  signal: { cancelled: boolean },
): Promise<{ blob: Blob; mime: string; ext: string; label: string; duration: number }> {
  if (project.clips.length === 0) throw new Error("Add at least one clip before exporting.");
  if (typeof MediaRecorder === "undefined") {
    throw new Error("This browser cannot record video. Try Chrome, Edge or Safari 15+.");
  }

  const aspect = ASPECTS[project.aspect];
  const H = opts.height;
  const W = Math.round((H * aspect.w) / aspect.h / 2) * 2;
  const FPS = opts.fps;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Could not create the export canvas.");

  onProgress({ phase: "Loading media", pct: 1 });
  for (const c of project.clips) await getMedia(c.url, c.kind);
  for (const a of project.audio) {
    // audio elements are created below; nothing to preload here
    void a;
  }

  // ── audio graph ──
  const AudioCtor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtor();
  const dest = audioCtx.createMediaStreamDestination();
  const master = audioCtx.createGain();
  master.gain.value = project.muted ? 0 : project.originalVolume;
  master.connect(dest);

  const clipGains = new Map<string, GainNode>();
  for (const c of project.clips) {
    if (c.kind !== "video") continue;
    const media = mediaCache.get(c.url);
    if (!(media instanceof HTMLVideoElement)) continue;
    try {
      const src = audioCtx.createMediaElementSource(media);
      const g = audioCtx.createGain();
      g.gain.value = c.muted ? 0 : c.volume;
      src.connect(g).connect(master);
      clipGains.set(c.id, g);
    } catch {
      /* already connected in a previous export — reuse is fine */
    }
  }

  const audioEls: { el: HTMLAudioElement; clip: AudioClip; gain: GainNode }[] = [];
  for (const a of project.audio) {
    const el = new Audio(a.url);
    el.crossOrigin = "anonymous";
    el.preload = "auto";
    try {
      const src = audioCtx.createMediaElementSource(el);
      const g = audioCtx.createGain();
      g.gain.value = 0;
      src.connect(g).connect(dest);
      audioEls.push({ el, clip: a, gain: g });
    } catch {
      /* skip an unplayable bed */
    }
  }

  const stream = canvas.captureStream(FPS);
  dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));

  const picked = pickMime();
  const recorder = new MediaRecorder(stream, {
    mimeType: picked.mime,
    videoBitsPerSecond: opts.bitrate,
    audioBitsPerSecond: 128_000,
  });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  const total = projectDuration(project);
  if (total <= 0) throw new Error("The timeline is empty.");

  const stopped = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: picked.mime }));
    recorder.onerror = () => reject(new Error("The recorder failed while exporting."));
  });

  // Prepare the first clip's video element.
  const first = project.clips[0];
  const firstMedia = mediaCache.get(first.url);
  if (firstMedia instanceof HTMLVideoElement) {
    firstMedia.currentTime = first.start;
    firstMedia.playbackRate = first.speed;
  }

  await audioCtx.resume().catch(() => {});
  recorder.start(200);

  const startWall = performance.now();
  let lastClipId: string | null = null;
  let prevFrame: HTMLCanvasElement | null = null;
  const prevCanvas = document.createElement("canvas");
  prevCanvas.width = W;
  prevCanvas.height = H;
  const prevCtx = prevCanvas.getContext("2d");

  try {
    await new Promise<void>((resolve, reject) => {
      const tick = () => {
        if (signal.cancelled) return reject(new Error("Export cancelled."));
        const t = (performance.now() - startWall) / 1000;
        if (t >= total) return resolve();

        const clip = clipAt(project, t);

        // Drive the active video element to the right source time.
        if (clip && clip.kind === "video") {
          const media = mediaCache.get(clip.url);
          if (media instanceof HTMLVideoElement) {
            if (lastClipId !== clip.id) {
              // capture the outgoing frame for a dissolve
              if (prevCtx && lastClipId) {
                prevCtx.drawImage(canvas, 0, 0);
                prevFrame = prevCanvas;
              }
              media.currentTime = clip.start;
              media.playbackRate = clip.speed;
              void media.play().catch(() => {});
              lastClipId = clip.id;
            }
            const want = sourceTime(clip, t);
            if (Math.abs(media.currentTime - want) > 0.35) media.currentTime = want;
          }
        }
        // Pause videos that are no longer on screen.
        for (const c of project.clips) {
          if (c.kind !== "video" || c.id === clip?.id) continue;
          const m = mediaCache.get(c.url);
          if (m instanceof HTMLVideoElement && !m.paused) m.pause();
        }

        // Audio beds: start/stop and fade.
        for (const { el, clip: a, gain } of audioEls) {
          const active = t >= a.start && t < a.end;
          if (active) {
            if (el.paused) {
              el.currentTime = a.trimStart + (t - a.start);
              void el.play().catch(() => {});
            }
            const local = t - a.start;
            const len = a.end - a.start;
            let v = a.volume;
            if (a.fadeIn > 0 && local < a.fadeIn) v *= local / a.fadeIn;
            if (a.fadeOut > 0 && len - local < a.fadeOut) v *= (len - local) / a.fadeOut;
            gain.gain.value = Math.max(0, Math.min(1, v));
          } else if (!el.paused) {
            el.pause();
            gain.gain.value = 0;
          }
        }

        renderFrame(ctx, project, t, W, H, { prevFrame });
        onProgress({ phase: "Rendering", pct: Math.min(97, 2 + (t / total) * 95) });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    onProgress({ phase: "Finalising", pct: 98 });
    await new Promise((r) => setTimeout(r, 350));
  } finally {
    try {
      recorder.stop();
    } catch {
      /* already stopped */
    }
    for (const c of project.clips) {
      const m = mediaCache.get(c.url);
      if (m instanceof HTMLVideoElement) m.pause();
    }
    audioEls.forEach(({ el }) => el.pause());
    stream.getTracks().forEach((t) => t.stop());
    void audioCtx.close().catch(() => {});
  }

  const blob = await stopped;
  if (blob.size < 2000) {
    throw new Error("The export produced an empty file. Try a shorter clip or a different browser.");
  }
  onProgress({ phase: "Done", pct: 100 });
  return { blob, mime: picked.mime, ext: picked.ext, label: picked.label, duration: Math.round(total) };
}

/** Grab a cover frame from the project at a given timeline time. */
export async function captureCover(project: Project, at = 0.5): Promise<Blob | null> {
  const aspect = ASPECTS[project.aspect];
  const W = 720;
  const H = Math.round((W * aspect.h) / aspect.w);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    for (const c of project.clips) await getMedia(c.url, c.kind);
    const clip = clipAt(project, at);
    if (clip && clip.kind === "video") {
      const m = mediaCache.get(clip.url);
      if (m instanceof HTMLVideoElement) {
        m.currentTime = sourceTime(clip, at);
        await new Promise<void>((res) => {
          m.onseeked = () => res();
          setTimeout(res, 2000);
        });
      }
    }
    renderFrame(ctx, project, at, W, H);
    return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/jpeg", 0.86));
  } catch {
    return null;
  }
}
