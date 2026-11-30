import { useEffect, useState } from "react";

/** Where an image's load stands: not yet answered, loaded with its natural size, or failed. */
export type ImageLoad = { status: "loading" } | { status: "loaded"; w: number; h: number } | { status: "failed" };

const LOADING: ImageLoad = { status: "loading" };

/**
 * Loads `src` off-screen and reports how it went, so a page can draw an image only once
 * it is there: an `<img>` that fails shows a broken-image icon, and a CSS mask that fails
 * draws nothing in a box that still takes up room. Null `src` stays "loading" forever;
 * callers treat no image as its own case.
 *
 * An image that loads with no size (a broken SVG can) counts as failed.
 */
export function useImageLoad(src: string | null): ImageLoad {
  const [result, setResult] = useState<{ src: string; load: ImageLoad } | null>(null);
  useEffect(() => {
    if (!src || typeof Image === "undefined") return;
    const img = new Image();
    img.onload = () =>
      setResult({
        src,
        load: img.naturalWidth > 0 && img.naturalHeight > 0 ? { status: "loaded", w: img.naturalWidth, h: img.naturalHeight } : { status: "failed" },
      });
    img.onerror = () => setResult({ src, load: { status: "failed" } });
    img.src = src;
    return () => {
      img.onload = null;
      img.onerror = null;
    };
  }, [src]);
  // Keyed by src so a replaced image never reports its predecessor's result.
  return src && result && result.src === src ? result.load : LOADING;
}
