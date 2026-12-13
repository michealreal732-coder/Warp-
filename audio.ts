/**
 * Audio normalisation for WARP uploads.
 *
 * WHY THIS EXISTS: the platform storage whitelist accepts `audio/mpeg`,
 * `audio/wav` and `audio/ogg` but REJECTS `audio/webm` and `audio/mp4` with
 * `storage put failed: 400`. MediaRecorder — the only way a browser records a
 * voice note — produces exactly `audio/webm;codecs=opus` (Chrome/Firefox) or
 * `audio/mp4` (Safari). Uploading that blob directly therefore always failed,
 * which is why voice notes never landed.
 *
 * So a recording is decoded with WebAudio and re-encoded as 16-bit PCM WAV
 * before it is uploaded. WAV is accepted by storage and plays in every browser,
 * so the recipient can always play the note. Nothing is faked: if decoding
 * fails we throw and the UI says the note could not be prepared.
 */

/** Decode any browser-playable audio blob into an AudioBuffer. */
async function decode(blob: Blob): Promise<AudioBuffer> {
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  try {
    const bytes = await blob.arrayBuffer();
    return await ctx.decodeAudioData(bytes.slice(0));
  } finally {
    void ctx.close().catch(() => {});
  }
}

/** Encode an AudioBuffer as a 16-bit PCM WAV blob. */
export function encodeWav(buffer: AudioBuffer): Blob {
  const numCh = Math.min(2, buffer.numberOfChannels);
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
  view.setUint16(20, 1, true); // PCM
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

/**
 * Convert a recorded/imported audio blob to a WAV File that storage accepts.
 * Falls back to the original blob only when it is already an accepted type.
 */
export async function toUploadableAudio(blob: Blob, baseName: string): Promise<File> {
  const type = (blob.type || "").split(";")[0].trim().toLowerCase();
  const accepted = type === "audio/wav" || type === "audio/mpeg" || type === "audio/ogg";
  if (accepted) {
    const ext = type === "audio/mpeg" ? "mp3" : type === "audio/ogg" ? "ogg" : "wav";
    return new File([blob], `${baseName}.${ext}`, { type });
  }
  const buffer = await decode(blob);
  const wav = encodeWav(buffer);
  return new File([wav], `${baseName}.wav`, { type: "audio/wav" });
}

/** Duration in whole seconds of an audio blob, or 0 if it cannot be read. */
export async function audioDuration(blob: Blob): Promise<number> {
  try {
    const buffer = await decode(blob);
    return Math.max(1, Math.round(buffer.duration));
  } catch {
    return 0;
  }
}
