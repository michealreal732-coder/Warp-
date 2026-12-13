/**
 * WARP's own audio beds.
 *
 * These are synthesised in the browser with WebAudio and rendered to WAV, so
 * WARP owns them outright — there is no third-party catalogue and no licensing
 * question. Each bed is a short loopable progression.
 */

export type Track = { id: string; title: string; mood: string; seconds: number };

export const TRACKS: Track[] = [
  { id: "emerald", title: "Emerald Drift", mood: "Chill", seconds: 16 },
  { id: "nightdrive", title: "Night Drive", mood: "Upbeat", seconds: 16 },
  { id: "softlight", title: "Soft Light", mood: "Lo-fi", seconds: 16 },
  { id: "horizon", title: "Horizon", mood: "Cinematic", seconds: 16 },
];

const cache = new Map<string, string>();

function noteFreq(semi: number): number {
  return 440 * Math.pow(2, (semi - 9) / 12);
}

const SCALES: Record<string, { root: number; steps: number[]; tempo: number; wave: OscillatorType }> = {
  emerald: { root: 0, steps: [0, 3, 7, 10, 12, 10, 7, 3], tempo: 0.5, wave: "sine" },
  nightdrive: { root: 2, steps: [0, 7, 12, 7, 5, 12, 7, 5], tempo: 0.375, wave: "triangle" },
  softlight: { root: -3, steps: [0, 4, 7, 11, 7, 4, 0, -5], tempo: 0.5, wave: "sine" },
  horizon: { root: -5, steps: [0, 5, 9, 12, 9, 5, 0, 7], tempo: 0.75, wave: "sawtooth" },
};

/** Render a track to a WAV object URL (cached per session). */
export async function renderTrack(id: string): Promise<string> {
  const hit = cache.get(id);
  if (hit) return hit;

  const spec = SCALES[id] ?? SCALES.emerald;
  const track = TRACKS.find((t) => t.id === id) ?? TRACKS[0];
  const sampleRate = 44100;
  const length = Math.floor(sampleRate * track.seconds);
  const OfflineCtor =
    window.OfflineAudioContext ??
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const ctx = new OfflineCtor(2, length, sampleRate);

  const master = ctx.createGain();
  master.gain.value = 0.5;
  master.connect(ctx.destination);

  // Pad: two detuned oscillators per chord tone.
  const chord = [spec.root, spec.root + 7, spec.root + 12];
  chord.forEach((semi, i) => {
    const osc = ctx.createOscillator();
    osc.type = spec.wave;
    osc.frequency.value = noteFreq(semi + 12);
    const g = ctx.createGain();
    g.gain.value = 0.06 - i * 0.012;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.12 + i * 0.05;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.02;
    lfo.connect(lfoGain).connect(g.gain);
    osc.connect(g).connect(master);
    osc.start(0);
    lfo.start(0);
    osc.stop(track.seconds);
    lfo.stop(track.seconds);
  });

  // Arpeggio.
  const stepDur = spec.tempo;
  const steps = Math.floor(track.seconds / stepDur);
  for (let i = 0; i < steps; i++) {
    const semi = spec.root + spec.steps[i % spec.steps.length] + 12;
    const t = i * stepDur;
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = noteFreq(semi);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.11, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + stepDur * 0.9);
    osc.connect(g).connect(master);
    osc.start(t);
    osc.stop(t + stepDur);
  }

  // Soft kick on the beat for the upbeat bed.
  if (id === "nightdrive") {
    for (let i = 0; i < track.seconds; i += 0.75) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(120, i);
      osc.frequency.exponentialRampToValueAtTime(45, i + 0.12);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.22, i);
      g.gain.exponentialRampToValueAtTime(0.001, i + 0.18);
      osc.connect(g).connect(master);
      osc.start(i);
      osc.stop(i + 0.2);
    }
  }

  const buffer = await ctx.startRendering();
  const url = URL.createObjectURL(encodeWav(buffer));
  cache.set(id, url);
  return url;
}

function encodeWav(buffer: AudioBuffer): Blob {
  const numCh = buffer.numberOfChannels;
  const len = buffer.length;
  const sampleRate = buffer.sampleRate;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = len * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));

  let offset = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([ab], { type: "audio/wav" });
}
