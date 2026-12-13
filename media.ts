/** Read a video's duration + dimensions from a local File before uploading. */
export function probeVideo(file: File): Promise<{ duration: number; width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.src = url;
    const done = (out: { duration: number; width: number; height: number }) => {
      URL.revokeObjectURL(url);
      resolve(out);
    };
    v.onloadedmetadata = () =>
      done({
        duration: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
        width: v.videoWidth,
        height: v.videoHeight,
      });
    v.onerror = () => done({ duration: 0, width: 0, height: 0 });
    setTimeout(() => done({ duration: 0, width: 0, height: 0 }), 8000);
  });
}

export function probeImage(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ width: 0, height: 0 });
    };
    img.src = url;
  });
}

/** Grab a poster frame from a video file (used for reel covers). */
export function capturePoster(file: File, at = 0.4): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.playsInline = true;
    v.src = url;
    const fail = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    v.onloadeddata = () => {
      try {
        v.currentTime = Math.min(at, (v.duration || 1) / 2);
      } catch {
        fail();
      }
    };
    v.onseeked = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = v.videoWidth || 720;
        canvas.height = v.videoHeight || 1280;
        const ctx = canvas.getContext("2d");
        if (!ctx) return fail();
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => {
          URL.revokeObjectURL(url);
          resolve(b);
        }, "image/jpeg", 0.82);
      } catch {
        fail();
      }
    };
    v.onerror = fail;
    setTimeout(fail, 10000);
  });
}
