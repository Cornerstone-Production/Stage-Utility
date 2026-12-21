import { clamp } from "@main/services/clamp";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { BrandLogo } from "../../components/brand-logo";
import { Button } from "../../components/ui";
import { cn } from "../../lib/cn";
import { logToServer } from "../../lib/client-log";
import { bindGesture, type GestureHandle } from "../../lib/pointer-gesture";
import { drawableSource } from "../../lib/sized-svg";
import { errorMessage } from "@main/services/errors";
import { CHECKER } from "./branding-cards";

// On-screen crop square. The exported PNG matches the cropped region's native
// resolution (so a high-res upload stays crisp on the kiosk/wall), capped to
// keep the stored data URL reasonable.
const VIEWPORT = 224;
const MAX_OUTPUT = 1024;
const MIN_OUTPUT = 256;
const MAX_ZOOM = 4; // relative to the "cover" scale

interface LogoCropperProps {
  /** Data URL of the image to crop (the ORIGINAL upload). */
  src: string;
  /** Saved transform to restore when re-editing (retains zoom/position). */
  initial?: { scale: number; x: number; y: number } | null;
  /**
   * Preview the image recoloured to the theme, matching how it will actually be
   * drawn. Off shows the artwork exactly as uploaded.
   */
  monochrome?: boolean;
  /** What is being cropped, for the labels: "logo", "icon", "image". */
  noun?: string;
  /** Say so when the area being saved is fewer than this many source pixels across. */
  sharpFrom?: number;
  /** Draw the viewport as a transparency checker, for art whose see-through areas matter. */
  checker?: boolean;
  /** Extra classes for the outer panel, e.g. to drop its border inside a dialog. */
  className?: string;
  onCancel: () => void;
  /** Returns the rendered crop plus the source + transform to persist. */
  onSave: (result: {
    logo: string;
    original: string;
    crop: { scale: number; x: number; y: number };
  }) => void;
}

/**
 * Pan + zoom an uploaded image within a square viewport and export a square
 * PNG, so logos of any size/aspect ratio fit cleanly in the sidebar and kiosk.
 *
 * `offset` is the image's top-left position in viewport pixels; `scale` is
 * displayed-pixels per source-pixel. Both are clamped so the image always
 * covers the viewport (no empty corners).
 */
export function LogoCropper({ src, initial, monochrome = false, noun = "logo", sharpFrom, checker = false, className, onCancel, onSave }: LogoCropperProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  /** What the image element is given: `src`, or a sized copy when it is an SVG
   *  (see sized-svg.ts). The ORIGINAL saved is always `src` itself. */
  const [work, setWork] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [minScale, setMinScale] = useState(1);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const gesture = useRef<GestureHandle | null>(null);
  const latest = useRef({ scale, nat });
  useEffect(() => {
    latest.current = { scale, nat };
  });
  // Let go of the window if the cropper closes mid-pan.
  useEffect(() => () => gesture.current?.cancel(), []);

  // One cropper per image: the caller keys it by `src`, so this never has to reset.
  useEffect(() => {
    let live = true;
    drawableSource(src).then(
      (w) => live && setWork(w),
      (err: unknown) => {
        if (!live) return;
        logToServer("branding", `the crop editor could not open the image: ${errorMessage(err)}`);
        setLoadError(errorMessage(err));
      },
    );
    return () => {
      live = false;
    };
  }, [src]);

  useEffect(() => {
    if (!work) return;
    const img = new Image();
    img.onload = () => {
      imgRef.current = img;
      const w = img.naturalWidth || 300;
      const h = img.naturalHeight || 300;
      const cover = Math.max(VIEWPORT / w, VIEWPORT / h);
      setNat({ w, h });
      setMinScale(cover);
      // Restore the saved transform when re-editing; otherwise center at cover.
      // `cover` is the minimum, so a saved (larger) scale lets the user zoom back out.
      const s = initial ? Math.max(cover, initial.scale) : cover;
      const o = initial
        ? { x: clamp(initial.x, VIEWPORT - w * s, 0), y: clamp(initial.y, VIEWPORT - h * s, 0) }
        : { x: (VIEWPORT - w * s) / 2, y: (VIEWPORT - h * s) / 2 };
      setScale(s);
      setOffset(o);
    };
    img.onerror = () => {
      logToServer("branding", "the crop editor could not decode the image");
      setLoadError("That image could not be read.");
    };
    img.src = work;
  }, [work, initial]);

  /** Hold a pan offset inside the image at this scale. Renamed off `clamp`,
   *  which now means the numeric one — two different functions under one name in
   *  one file is how a rename turns into a silent recursion. */
  function clampOffset(o: { x: number; y: number }, s: number, dims: { w: number; h: number }) {
    return {
      x: clamp(o.x, VIEWPORT - dims.w * s, 0),
      y: clamp(o.y, VIEWPORT - dims.h * s, 0),
    };
  }

  function onZoom(next: number) {
    if (!nat) return;
    const ns = clamp(next, minScale, minScale * MAX_ZOOM);
    // Zoom about the viewport center so the focal point stays put.
    setOffset((prev) =>
      clampOffset(
        {
          x: VIEWPORT / 2 - (VIEWPORT / 2 - prev.x) * (ns / scale),
          y: VIEWPORT / 2 - (VIEWPORT / 2 - prev.y) * (ns / scale),
        },
        ns,
        nat,
      ),
    );
    setScale(ns);
  }

  function onPointerDown(e: ReactPointerEvent) {
    // One pointer, on the window, always ended: a second finger cannot pan the image.
    const start = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
    if (gesture.current) return;
    gesture.current = bindGesture(e.currentTarget, e.pointerId, {
      move: (ev) => {
        // The zoom and the image as they are NOW: a wheel zoom can land mid-pan.
        const { scale: s, nat: dims } = latest.current;
        if (!dims) return;
        setOffset(clampOffset({ x: start.ox + (ev.clientX - start.x), y: start.oy + (ev.clientY - start.y) }, s, dims));
      },
      end: () => {
        gesture.current = null;
      },
    });
  }

  function save() {
    const img = imgRef.current;
    if (!img) return;
    // The viewport maps onto a square source region `sSize` source-pixels wide.
    // Export at that native resolution (no upscaling beyond the source), clamped
    // to [MIN_OUTPUT, MAX_OUTPUT], so high-res uploads stay sharp.
    const sSize = VIEWPORT / scale;
    const output = Math.round(clamp(sSize, MIN_OUTPUT, MAX_OUTPUT));
    const canvas = document.createElement("canvas");
    canvas.width = output;
    canvas.height = output;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      logToServer("branding", "the crop editor could not get a canvas to draw the crop on");
      setLoadError("Could not prepare the image. Try again, or use another browser.");
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, -offset.x / scale, -offset.y / scale, sSize, sSize, 0, 0, output, output);
    onSave({
      logo: canvas.toDataURL("image/png"),
      original: src,
      crop: { scale, x: offset.x, y: offset.y },
    });
  }

  return (
    <div className={cn("flex flex-col gap-3 rounded-lg border border-gray-a4 bg-gray-a2 p-4", className)}>
      <span className="text-caption1 text-gray-11 font-medium">Position &amp; zoom your {noun}</span>
      <div className="flex items-start gap-4 flex-wrap">
        <div
          // text-fg is explicit rather than inherited: the recoloured preview fills
          // from currentColor, so the viewport must state the colour it is previewing
          // against, exactly as the thumbnail tiles do.
          className={cn(
            "relative rounded-md overflow-hidden text-fg touch-none cursor-grab active:cursor-grabbing shrink-0",
            checker ? cn("bg-gray-2", CHECKER) : "bg-gray-3",
          )}
          style={{ width: VIEWPORT, height: VIEWPORT }}
          onPointerDown={onPointerDown}
        >
          {nat &&
            (monochrome ? (
              // Recoloured exactly as the app will draw it. A single-colour logo is
              // usually white artwork meant for a dark kiosk, so showing the raw file
              // here rendered it invisible against the light viewport — you were
              // positioning something you could not see.
              <BrandLogo
                logo={work ?? src}
                monochrome
                className="absolute select-none max-w-none"
                style={{ width: nat.w * scale, height: nat.h * scale, left: offset.x, top: offset.y }}
              />
            ) : (
              <img
                src={work ?? src}
                alt=""
                draggable={false}
                className="absolute select-none max-w-none"
                style={{ width: nat.w * scale, height: nat.h * scale, left: offset.x, top: offset.y }}
              />
            ))}
          <div className="absolute inset-0 ring-1 ring-inset ring-white/10 rounded-md pointer-events-none" />
        </div>

        <div className="flex flex-col gap-3 flex-1 min-w-[180px]">
          <label className="flex flex-col gap-1">
            <span className="text-caption1 text-gray-9">Zoom</span>
            <input
              type="range"
              min={minScale}
              max={minScale * MAX_ZOOM}
              step={(minScale * MAX_ZOOM) / 100}
              value={scale}
              onChange={(e) => onZoom(parseFloat(e.target.value))}
              aria-label="Zoom"
            />
          </label>
          {!loadError && sharpFrom !== undefined && nat && VIEWPORT / scale < sharpFrom && (
            <p className="text-caption2 text-warn-11">
              The area being saved is {Math.round(VIEWPORT / scale)} × {Math.round(VIEWPORT / scale)}.{" "}
              {sharpFrom} × {sharpFrom} or larger looks sharpest, so this may look soft.
            </p>
          )}
          {loadError ? (
            <p role="alert" className="text-caption2 text-danger-11">
              {loadError}
            </p>
          ) : (
            <p className="text-caption2 text-gray-9">
              Drag the image to reposition. The square area is what gets saved.
            </p>
          )}
          <div className="flex items-center gap-2 mt-1">
            <Button variant="accent" size="small" onClick={save} disabled={!nat}>
              Save {noun}
            </Button>
            <Button variant="transparent" size="small" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
