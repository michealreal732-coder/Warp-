import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "../../../server/routers";

/**
 * A vanilla (non-React) tRPC client for uploads.
 *
 * `trpc.files.*` from `createTRPCReact` is a HOOK proxy — it only exposes
 * `useMutation`, so calling `.mutateAsync` on it is read as a hook name and
 * throws `hooks[lastArg] is not a function`. Uploads run outside React's
 * render cycle, so they use this client instead.
 */
const client = createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url: "/trpc", transformer: superjson })],
});


export type UploadedFile = {
  key: string;
  url: string;
  name: string;
  size: number;
  mime: string;
};

/** Raw bytes per chunk. Must stay under the server's CHUNK_MAX_BYTES (90 KB). */
const CHUNK_BYTES = 80 * 1024;

/**
 * Real upload. The bytes are sent to WARP's own server in chunks, which PUTs
 * them to signed storage and commits the record — the storage bucket has no
 * CORS policy, so a browser cannot PUT to it directly.
 *
 * Progress is reported per chunk. A failure at any step throws with the
 * server's message, so nothing ever reports a successful upload that did not
 * land.
 */
export async function uploadFile(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<UploadedFile> {
  // Audio recorded by MediaRecorder is audio/webm or audio/mp4, and the storage
  // whitelist rejects both. Normalise to WAV before the bytes leave the browser
  // (see lib/audio.ts) so a voice note actually lands.
  if (isAudioFile(file)) {
    const { toUploadableAudio } = await import("@/lib/audio");
    const base = (file.name || "audio").replace(/\.[^.]+$/, "");
    file = await toUploadableAudio(file, base);
  }
  const contentType = file.type || guessMime(file.name);
  const total = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));

  onProgress?.(0);

  const { uploadId } = await client.files.begin.mutate({
    name: file.name || "upload",
    contentType,
    total,
  });

  try {
    for (let i = 0; i < total; i++) {
      const slice = file.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
      const data = await readAsBase64(slice);
      await client.files.chunk.mutate({ uploadId, index: i, data });
      // 0–90% is the transfer; the server-side PUT + commit is the last 10%.
      onProgress?.(Math.round(((i + 1) / total) * 90));
    }

    const record = await client.files.finish.mutate({ uploadId });
    onProgress?.(100);
    return {
      key: record.key,
      url: record.url,
      name: record.name,
      size: Number(record.size ?? file.size),
      mime: record.mime ?? contentType,
    };
  } catch (e) {
    // Best-effort cleanup so a failed upload does not hold server memory.
    void client.files.abort.mutate({ uploadId }).catch(() => {});
    throw e instanceof Error ? e : new Error("Upload failed.");
  }
}

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      if (comma < 0) return reject(new Error("Could not read that file."));
      resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(blob);
  });
}

function isAudioFile(file: File): boolean {
  const type = (file.type || "").toLowerCase();
  if (type.startsWith("audio/")) return true;
  // Only unambiguous audio extensions. `.webm` and `.mp4` are deliberately
  // excluded: they are usually VIDEO, and routing a video through the audio
  // decoder would fail. A recorder's webm always carries audio/webm, so the
  // type check above already catches it.
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return ["m4a", "opus", "aac", "wav", "mp3"].includes(ext) && type === "";
}

function guessMime(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    pdf: "application/pdf",
    txt: "text/plain",
    csv: "text/csv",
    json: "application/json",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    // ogg / m4a / mov are NOT mapped: the storage whitelist rejects
    // audio/ogg, audio/mp4 and video/quicktime, so guessing them would only
    // produce a failed upload. They fall through to octet-stream and are
    // refused up front with a clear message.
    mp4: "video/mp4",
    webm: "video/webm",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Content types the platform's storage whitelist accepts. */
export const ACCEPTED_DOC_TYPES =
  ".pdf,.txt,.csv,.json,.doc,.docx,.xls,.xlsx,application/pdf,text/plain,text/csv,application/json,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const ACCEPTED_IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp,image/avif";
// .mov is deliberately absent: the platform storage whitelist rejects
// video/quicktime, so offering it would only produce a failed upload.
export const ACCEPTED_VIDEO_TYPES = "video/mp4,video/webm";
export const ACCEPTED_AUDIO_TYPES = "audio/mpeg,audio/wav";

const DOC_MIMES = [
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

export function isAcceptedDoc(file: File): boolean {
  if (DOC_MIMES.includes(file.type)) return true;
  const ext = file.name.split(".").pop()?.toLowerCase();
  return ["pdf", "txt", "csv", "json", "doc", "docx", "xls", "xlsx"].includes(ext ?? "");
}

export { CHUNK_BYTES };
