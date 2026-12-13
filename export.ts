/**
 * WARP video export engine.
 *
 * Renders the edit decision list onto a 720×1280 canvas frame by frame, mixes
 * the audio (clip sound + music bed + voice-over) through a WebAudio graph, and
 * records the result with MediaRecorder. The WARP watermark is drawn into every
 * frame, so it is burned into the exported file itself.
 *
 * Nothing here is simulated: if the browser cannot record, export throws.
 */

export type Clip = {
  id: string;
  url: string;
  name: string;
  duration: number;
  start: number;
  end: number;
  speed: number;
  volume: number;
  filter: string;
  transition: "none" | "fade" | "slide";
};

export type Overlay = {
  id: string;
  kind: "text" | "sticker";
  value: string;
  x: number; // 0..1
  y: number; // 0..1
  size: number; // px at 720 width
  color: string;
  start: number; // seconds on the timeline
  end: number;
};

export type Project = {
  clips: Clip[];
  overlays: Overlay[];
  musicUrl: string | null;
  musicVolume: number;
  voiceoverUrl: string | null;
  voiceoverVolume: number;
  originalVolume: number;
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
];

export const TRANSITIONS: { id: Clip["transition"]; label: string }[] = [
  { id: "none", label: "Cut" },
  { id: "fade", label: "Fade" },
  { id: "slide", label: "Slide" },
];

export function timelineDuration(p: Project): number {
  return p.clips.reduce((sum, c) => sum + Math.max(0, (c.end - c.start) / c.speed), 0);
}

function loadVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.src = url;
    v.crossOrigin = "anonymous";
    v.muted = false;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadedmetadata = () => resolve(v);
    v.onerror = () => reject(new Error("A clip could not be loaded for export."));
    setTimeout(() => reject(new Error("A clip took too long to load for export.")), 20000);
  });
}

function drawCover(ctx: CanvasRenderingContext2D, v: HTMLVideoElement, w: number, h: number) {
  const vw = v.videoWidth || 720;
  const vh = v.videoHeight || 1280;
  const scale = Math.max(w / vw, h / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  ctx.drawImage(v, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

function drawWatermark(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const pad = 22;
  const label = "WARP";
  ctx.save();
  ctx.font = "800 30px Inter, system-ui, sans-serif";
  const tw = ctx.measureText(label).width;
  const boxW = tw + 54;
  const boxH = 46;
  const x = w - boxW - pad;
  const y = h - boxH - pad;
  ctx.globalAlpha = 0.82;
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, 12);
  ctx.fill();
  // emerald W tile
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#10b981";
  ctx.beginPath();
  ctx.roundRect(x + 8, y + 8, 30, 30, 8);
  ctx.fill();
  ctx.fillStyle = "#04120c";
  ctx.font = "900 18px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("W", x + 23, y + 24);
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 22px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(label, x + 44, y + 24);
  ctx.restore();
}

function drawOverlays(ctx: CanvasRenderingContext2D, overlays: Overlay[], t: number, w: number, h: number) {
  for (const o of overlays) {
    if (t < o.start || t > o.end) continue;
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (o.kind === "text") {
      ctx.font = `800 ${o.size}px Inter, system-ui, sans-serif`;
      ctx.lineWidth = Math.max(3, o.size / 12);
      ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.fillStyle = o.color;
      const lines = o.value.split("\n");
      lines.forEach((line, i) => {
        const y = o.y * h + (i - (lines.length - 1) / 2) * o.size * 1.2;
        ctx.strokeText(line, o.x * w, y);
        ctx.fillText(line, o.x * w, y);
      });
    } else {
      ctx.font = `${o.size}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
      ctx.fillText(o.value, o.x * w, o.y * h);
    }
    ctx.restore();
  }
}

export type ExportProgress = { phase: string; pct: number };

export async function exportProject(
  project: Project,
  onProgress: (p: ExportProgress) => void,
  signal?: { cancelled: boolean },
): Promise<{ blob: Blob; duration: number; mime: string }> {
  if (project.clips.length === 0) throw new Error("Add at least one clip before exporting.");
  if (typeof MediaRecorder === "undefined") {
    throw new Error("This browser cannot record video. Try Chrome on Android or desktop.");
  }

  const W = 720;
  const H = 1280;
  const FPS = 30;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create the export canvas.");

  onProgress({ phase: "Loading clips", pct: 2 });
  const videos: HTMLVideoElement[] = [];
  for (const clip of project.clips) {
    const v = await loadVideo(clip.url);
    videos.push(v);
  }

  // ── audio graph ───────────────────────────────────────────────────────────
  const AudioCtor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtor();
  const dest = audioCtx.createMediaStreamDestination();

  const clipGains: GainNode[] = [];
  videos.forEach((v, i) => {
    try {
      const src = audioCtx.createMediaElementSource(v);
      const g = audioCtx.createGain();
      g.gain.value = project.clips[i].volume * project.originalVolume;
      src.connect(g).connect(dest);
      clipGains.push(g);
    } catch {
      clipGains.push(audioCtx.createGain());
    }
  });

  let musicEl: HTMLAudioElement | null = null;
  if (project.musicUrl) {
    musicEl = new Audio(project.musicUrl);
    musicEl.loop = true;
    musicEl.crossOrigin = "anonymous";
    try {
      const src = audioCtx.createMediaElementSource(musicEl);
      const g = audioCtx.createGain();
      g.gain.value = project.musicVolume;
      src.connect(g).connect(dest);
    } catch {
      /* music is optional */
    }
  }

  let voiceEl: HTMLAudioElement | null = null;
  if (project.voiceoverUrl) {
    voiceEl = new Audio(project.voiceoverUrl);
    voiceEl.crossOrigin = "anonymous";
    try {
      const src = audioCtx.createMediaElementSource(voiceEl);
      const g = audioCtx.createGain();
      g.gain.value = project.voiceoverVolume;
      src.connect(g).connect(dest);
    } catch {
      /* voice-over is optional */
    }
  }

  const stream = canvas.captureStream(FPS);
  dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));

  const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
    ? "video/webm;codecs=vp9,opus"
    : MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus")
      ? "video/webm;codecs=vp8,opus"
      : MediaRecorder.isTypeSupported("video/webm")
        ? "video/webm"
        : "video/mp4";

  const recorder = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: 4_500_000,
    audioBitsPerSecond: 128_000,
  });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  const total = timelineDuration(project);
  let elapsed = 0;

  const stopped = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
    recorder.onerror = () => reject(new Error("The recorder failed while exporting."));
  });

  await audioCtx.resume().catch(() => {});
  recorder.start(250);
  if (musicEl) void musicEl.play().catch(() => {});
  if (voiceEl) void voiceEl.play().catch(() => {});

  const startWall = performance.now();

  try {
    for (let i = 0; i < project.clips.length; i++) {
      if (signal?.cancelled) throw new Error("Export cancelled.");
      const clip = project.clips[i];
      const v = videos[i];
      const clipLen = Math.max(0.1, (clip.end - clip.start) / clip.speed);

      v.currentTime = clip.start;
      v.playbackRate = clip.speed;
      v.muted = false;
      v.volume = 1;
      await new Promise<void>((res) => {
        const onSeek = () => {
          v.removeEventListener("seeked", onSeek);
          res();
        };
        v.addEventListener("seeked", onSeek);
        setTimeout(res, 1200);
      });
      await v.play().catch(() => {});

      const clipStartWall = performance.now();
      let lastFrame = -1;

      await new Promise<void>((resolve) => {
        const render = () => {
          if (signal?.cancelled) return resolve();
          const localT = (performance.now() - clipStartWall) / 1000;
          if (localT >= clipLen || v.ended) return resolve();

          const frame = Math.floor(localT * FPS);
          if (frame !== lastFrame) {
            lastFrame = frame;
            ctx.save();
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, W, H);
            ctx.filter = clip.filter === "none" ? "none" : clip.filter;
            drawCover(ctx, v, W, H);
            ctx.filter = "none";

            // transition in/out
            if (clip.transition === "fade") {
              const fade = 0.35;
              const a = Math.min(1, localT / fade, (clipLen - localT) / fade);
              if (a < 1) {
                ctx.fillStyle = `rgba(0,0,0,${1 - Math.max(0, a)})`;
                ctx.fillRect(0, 0, W, H);
              }
            } else if (clip.transition === "slide") {
              const slide = 0.3;
              if (localT < slide) {
                const p = localT / slide;
                ctx.fillStyle = `rgba(0,0,0,${1 - p})`;
                ctx.fillRect(0, 0, W, H);
              }
            }

            drawOverlays(ctx, project.overlays, elapsed + localT, W, H);
            drawWatermark(ctx, W, H);
            ctx.restore();
          }

          const pct = Math.min(96, 4 + ((elapsed + localT) / total) * 92);
          onProgress({ phase: `Rendering clip ${i + 1} of ${project.clips.length}`, pct });
          requestAnimationFrame(render);
        };
        requestAnimationFrame(render);
      });

      v.pause();
      elapsed += clipLen;
    }

    // Hold the last frame briefly so the recorder flushes it.
    await new Promise((r) => setTimeout(r, 320));
    onProgress({ phase: "Finalising", pct: 98 });
  } finally {
    try {
      recorder.stop();
    } catch {
      /* already stopped */
    }
    videos.forEach((v) => {
      v.pause();
      v.src = "";
    });
    musicEl?.pause();
    voiceEl?.pause();
    stream.getTracks().forEach((t) => t.stop());
    void audioCtx.close().catch(() => {});
  }

  const blob = await stopped;
  if (blob.size < 2000) {
    throw new Error("The export produced an empty file. Try a shorter clip or a different browser.");
  }
  const wall = (performance.now() - startWall) / 1000;
  onProgress({ phase: "Done", pct: 100 });
  return { blob, duration: Math.round(Math.min(total, wall + 1)), mime };
}

/** Grab a cover frame from the first clip at a given offset. */
export async function captureCover(project: Project, at = 0.5): Promise<Blob | null> {
  const clip = project.clips[0];
  if (!clip) return null;
  try {
    const v = await loadVideo(clip.url);
    v.currentTime = Math.min(clip.start + at, clip.end);
    await new Promise<void>((res) => {
      v.onseeked = () => res();
      setTimeout(res, 2500);
    });
    const canvas = document.createElement("canvas");
    canvas.width = 720;
    canvas.height = 1280;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.filter = clip.filter === "none" ? "none" : clip.filter;
    drawCover(ctx, v, 720, 1280);
    ctx.filter = "none";
    drawWatermark(ctx, 720, 1280);
    return await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/jpeg", 0.85));
  } catch {
    return null;
  }
}
