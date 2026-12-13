import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Real browser camera access via the MediaDevices API.
 *
 * The browser's own permission prompt is the only permission system here — this
 * hook never fakes one and never tries to bypass a block. Once the user has
 * granted access the browser remembers it, so `start()` reuses the grant instead
 * of prompting again. A denial is reported with the exact reason and, where the
 * browser exposes it, whether the block is permanent (so the UI can point at
 * browser settings).
 */
export type CameraState = "idle" | "requesting" | "ready" | "denied" | "unavailable";

export type CameraError = {
  message: string;
  /** True when the browser has a persistent block — only settings can undo it. */
  blocked: boolean;
};

export function useCamera() {
  const [state, setState] = useState<CameraState>("idle");
  const [error, setError] = useState<CameraError | null>(null);
  const [facing, setFacing] = useState<"user" | "environment">("environment");
  const [hasMultipleCameras, setHasMultipleCameras] = useState(false);

  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const stop = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setState("idle");
  }, []);

  /** Ask the browser whether camera permission is already granted. */
  const permissionState = useCallback(async (): Promise<PermissionState | "unknown"> => {
    try {
      const perms = navigator.permissions as unknown as {
        query?: (d: { name: string }) => Promise<PermissionStatus>;
      };
      if (!perms?.query) return "unknown";
      const status = await perms.query({ name: "camera" });
      return status.state;
    } catch {
      return "unknown";
    }
  }, []);

  const start = useCallback(
    async (opts: { audio?: boolean; facingMode?: "user" | "environment" } = {}) => {
      const wantFacing = opts.facingMode ?? facing;
      setError(null);

      if (!navigator.mediaDevices?.getUserMedia) {
        setState("unavailable");
        setError({
          message: "This browser can't open a camera. Try Chrome or Safari, or import a video instead.",
          blocked: false,
        });
        return null;
      }

      setState("requesting");
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: wantFacing,
            width: { ideal: 1080 },
            height: { ideal: 1920 },
          },
          audio: opts.audio ?? true,
        });

        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setState("ready");

        // Count cameras so the UI only offers a flip button when it can work.
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          setHasMultipleCameras(devices.filter((d) => d.kind === "videoinput").length > 1);
        } catch {
          setHasMultipleCameras(false);
        }
        return stream;
      } catch (e) {
        const name = e instanceof DOMException ? e.name : "";
        const perm = await permissionState();
        const blocked = name === "NotAllowedError" && perm === "denied";
        setState(blocked ? "denied" : name === "NotFoundError" ? "unavailable" : "denied");
        setError({
          message:
            name === "NotAllowedError"
              ? blocked
                ? "Camera access is blocked for this site. Open your browser's site settings, allow Camera, then reload."
                : "Camera permission was declined. Allow camera access when your browser asks, then try again."
              : name === "NotFoundError" || name === "OverconstrainedError"
                ? "No camera was found on this device. You can still import a video."
                : name === "NotReadableError"
                  ? "The camera is in use by another app. Close it and try again."
                  : "The camera could not be opened. You can still import a video.",
          blocked,
        });
        return null;
      }
    },
    [facing, permissionState],
  );

  /** Switch front/rear. Reuses the existing grant — no second prompt. */
  const flip = useCallback(async () => {
    const next = facing === "user" ? "environment" : "user";
    setFacing(next);
    if (state === "ready" || state === "requesting") {
      await start({ facingMode: next });
    }
  }, [facing, state, start]);

  useEffect(() => () => stop(), [stop]);

  return {
    state,
    error,
    facing,
    hasMultipleCameras,
    videoRef,
    streamRef,
    start,
    stop,
    flip,
    permissionState,
  };
}
