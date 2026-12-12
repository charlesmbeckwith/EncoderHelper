import { useEffect, useRef, useState } from "react";
import type { CropRect } from "./types";
import { BusyWheel } from "./Progress";

type Props = { image: string | null; pending: boolean; sourceWidth: number; sourceHeight: number; crop: CropRect | null;
  disabled: boolean; onChange: (crop: CropRect | null) => void };
type Handle = "move" | "draw" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
const handles: { id: Handle; name: string }[] = [
  { id: "nw", name: "top left" }, { id: "n", name: "top" }, { id: "ne", name: "top right" },
  { id: "e", name: "right" }, { id: "se", name: "bottom right" }, { id: "s", name: "bottom" },
  { id: "sw", name: "bottom left" }, { id: "w", name: "left" }
];

type CropView = { x: number; y: number; width: number; height: number };
type CropDrag = { kind: Handle; pointerX: number; pointerY: number; dx: number; dy: number;
  anchorX: number; anchorY: number; crop: CropRect };

function viewForCrop(crop: CropRect, width: number, height: number): CropView {
  const w = Math.min(width, Math.max(width / 8, crop.width * 1.28));
  const h = Math.min(height, Math.max(height / 8, crop.height * 1.28));
  return { x: Math.max(0, Math.min(width - w, crop.x + crop.width / 2 - w / 2)),
    y: Math.max(0, Math.min(height - h, crop.y + crop.height / 2 - h / 2)), width: w, height: h };
}

export function clampCrop(value: CropRect, width: number, height: number): CropRect {
  const even = (n: number) => Math.round(n / 2) * 2;
  const w = Math.min(Math.floor(width / 2) * 2, Math.max(2, even(value.width)));
  const h = Math.min(Math.floor(height / 2) * 2, Math.max(2, even(value.height)));
  return { x: Math.max(0, Math.min(Math.floor((width - w) / 2) * 2, even(value.x))),
    y: Math.max(0, Math.min(Math.floor((height - h) / 2) * 2, even(value.y))), width: w, height: h };
}

export default function CropEditor({ image, pending, sourceWidth: width, sourceHeight: height, crop, disabled, onChange }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const [aspect, setAspect] = useState("free");
  const [autoZoom, setAutoZoom] = useState(true);
  const [view, setView] = useState<CropView>({ x: 0, y: 0, width, height });
  const viewRef = useRef(view);
  const animation = useRef(0);
  const drag = useRef<CropDrag | null>(null);
  const full = { x: 0, y: 0, width: Math.floor(width / 2) * 2, height: Math.floor(height / 2) * 2 };
  const area = crop ?? full;
  const areaRef = useRef(area);
  areaRef.current = area;
  const ratio = aspect === "free" ? null : Number(aspect.split(":")[0]) / Number(aspect.split(":")[1]);
  function showView(next: CropView) { viewRef.current = next; setView(next); }
  function animateView(target: CropView) {
    cancelAnimationFrame(animation.current);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { showView(target); return; }
    const initial = { ...viewRef.current };
    const started = performance.now();
    function tick(now: number) {
      const t = Math.min(1, (now - started) / 200);
      const blend = 1 - Math.pow(1 - t, 3);
      showView({ x: initial.x + (target.x - initial.x) * blend, y: initial.y + (target.y - initial.y) * blend,
        width: initial.width + (target.width - initial.width) * blend, height: initial.height + (target.height - initial.height) * blend });
      if (t < 1) animation.current = requestAnimationFrame(tick);
    }
    animation.current = requestAnimationFrame(tick);
  }
  useEffect(() => {
    if (!drag.current) animateView(autoZoom ? viewForCrop(areaRef.current, width, height) : { x: 0, y: 0, width, height });
    // Only source geometry and crop coordinates control the view, never the animation itself.
  }, [area.x, area.y, area.width, area.height, autoZoom, width, height]);
  useEffect(() => () => cancelAnimationFrame(animation.current), []);

  function update(rect: CropRect) {
    const next = clampCrop(rect, width, height);
    areaRef.current = next;
    onChange(next);
    if (autoZoom && drag.current) {
      // A held handle never triggers zoom-in. Expanding beyond the view reveals more source.
      const current = viewRef.current;
      const needed = viewForCrop(next, width, height);
      const x = Math.min(current.x, needed.x), y = Math.min(current.y, needed.y);
      const right = Math.max(current.x + current.width, needed.x + needed.width);
      const bottom = Math.max(current.y + current.height, needed.y + needed.height);
      if (x < current.x || y < current.y || right > current.x + current.width || bottom > current.y + current.height) {
        showView({ x, y, width: right - x, height: bottom - y });
      }
    }
  }
  function start(event: React.PointerEvent, kind: Handle) {
    if (disabled || event.button !== 0 || !image) return;
    event.preventDefault(); event.stopPropagation();
    cancelAnimationFrame(animation.current);
    const rect = stage.current!.getBoundingClientRect();
    const camera = viewRef.current;
    drag.current = { kind, pointerX: event.clientX, pointerY: event.clientY, dx: 0, dy: 0, crop: { ...area },
      anchorX: camera.x + (event.clientX - rect.left) / rect.width * camera.width,
      anchorY: camera.y + (event.clientY - rect.top) / rect.height * camera.height };
    stage.current!.setPointerCapture(event.pointerId);
  }
  function finish() {
    if (!drag.current) return;
    drag.current = null;
    animateView(autoZoom ? viewForCrop(areaRef.current, width, height) : { x: 0, y: 0, width, height });
  }
  function resize(kind: Handle, initial: CropRect, dx: number, dy: number) {
    let { x, y, width: w, height: h } = initial;
    const minimum = Math.min(32, width, height);
    if (kind === "move") return update({ ...initial, x: x + dx, y: y + dy });
    if (kind.includes("w")) { x = Math.max(0, Math.min(initial.x + initial.width - minimum, x + dx)); w = initial.x + initial.width - x; }
    if (kind.includes("e")) w = Math.max(minimum, Math.min(width - x, w + dx));
    if (kind.includes("n")) { y = Math.max(0, Math.min(initial.y + initial.height - minimum, y + dy)); h = initial.y + initial.height - y; }
    if (kind.includes("s")) h = Math.max(minimum, Math.min(height - y, h + dy));
    if (ratio) {
      if (kind === "n" || kind === "s" || Math.abs(dy) > Math.abs(dx)) w = h * ratio;
      else h = w / ratio;
      const maxW = kind.includes("w") ? initial.x + initial.width : width - initial.x;
      const maxH = kind.includes("n") ? initial.y + initial.height : height - initial.y;
      const factor = Math.min(1, maxW / w, maxH / h);
      w *= factor; h *= factor;
      x = kind.includes("w") ? initial.x + initial.width - w : initial.x;
      y = kind.includes("n") ? initial.y + initial.height - h : initial.y;
    }
    update({ x, y, width: w, height: h });
  }
  function chooseAspect(value: string) {
    setAspect(value);
    if (value === "free") return;
    const [a, b] = value.split(":").map(Number);
    const r = a / b;
    const w = Math.min(area.width, area.height * r);
    const h = w / r;
    update({ x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h });
  }
  return <div className="crop-editor">
    <div className="section-heading"><h3>Crop the source</h3><button type="button" onClick={() => { setAspect("free"); onChange(null); }} disabled={disabled}>Reset crop</button></div>
    <p className="muted fine-print">Drag an edge, then release to zoom in for alignment. Expand the crop to zoom back out. Drag inside to move it.</p>
    <div className="crop-view-controls">
      <label className="line"><input type="checkbox" checked={autoZoom} disabled={disabled} onChange={e => setAutoZoom(e.target.checked)} /><span>Auto zoom</span></label>
      <span className="muted fine-print" aria-live="polite">{view.width < width * 0.98 || view.height < height * 0.98 ? "Zoomed crop view" : "Full frame"}</span>
      <button type="button" className="quiet" disabled={disabled} onClick={() => setAutoZoom(false)}>Show full frame</button>
    </div>
    <div className="crop-stage-wrap">
      <div className="crop-stage" ref={stage} style={{ aspectRatio: `${view.width} / ${view.height}`, maxWidth: `calc(48vh * ${view.width / view.height})` }}
        data-view-x={view.x} data-view-y={view.y} data-view-width={view.width} data-view-height={view.height}
        onPointerDown={e => start(e, "draw")}
        onPointerMove={event => {
          const active = drag.current;
          if (!active) return;
          const rect = stage.current!.getBoundingClientRect();
          // Integrate pointer movement in the visible source coordinates, so reframing cannot change the crop on its own.
          active.dx += (event.clientX - active.pointerX) / rect.width * viewRef.current.width;
          active.dy += (event.clientY - active.pointerY) / rect.height * viewRef.current.height;
          active.pointerX = event.clientX; active.pointerY = event.clientY;
          const dx = active.dx, dy = active.dy;
          if (active.kind === "draw") {
            const x = Math.max(0, Math.min(width - 2, active.anchorX));
            const y = Math.max(0, Math.min(height - 2, active.anchorY));
            const px = Math.max(0, Math.min(width, x + dx));
            const py = Math.max(0, Math.min(height, y + dy));
            let w = Math.max(2, Math.abs(px - x)), h = Math.max(2, Math.abs(py - y));
            if (ratio) { w = Math.min(w, h * ratio); h = w / ratio; }
            update({ x: px < x ? x - w : x, y: py < y ? y - h : y, width: w, height: h });
          } else resize(active.kind, active.crop, dx, dy);
        }}
        onPointerUp={event => { finish(); if (stage.current?.hasPointerCapture(event.pointerId)) stage.current.releasePointerCapture(event.pointerId); }}
        onPointerCancel={finish} onLostPointerCapture={finish}>
        <div className="crop-scene" style={{ left: `${-view.x / view.width * 100}%`, top: `${-view.y / view.height * 100}%`,
          width: `${width / view.width * 100}%`, height: `${height / view.height * 100}%` }}>
        {image && <img src={image} alt="Uncropped source for crop selection" draggable={false} />}
        {image ? <div className="crop-box" style={{ left: `${area.x / width * 100}%`, top: `${area.y / height * 100}%`, width: `${area.width / width * 100}%`, height: `${area.height / height * 100}%` }}>
          <button className="crop-move" type="button" aria-label="Move crop area" disabled={disabled} onPointerDown={e => start(e, "move")}
            onKeyDown={e => { if (e.key.startsWith("Arrow")) { e.preventDefault(); const step = e.shiftKey ? 20 : 2; update({ ...area, x: area.x + (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0), y: area.y + (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0) }); } }}>
            <span className="crop-thirds" aria-hidden="true" /></button>
          {handles.map(handle => <button type="button" key={handle.id} className={`crop-handle crop-${handle.id}`} aria-label={`Resize crop ${handle.name}`} disabled={disabled}
            onPointerDown={e => start(e, handle.id)} onKeyDown={e => { if (e.key.startsWith("Arrow")) { e.preventDefault(); const step = e.shiftKey ? 20 : 2; resize(handle.id, area, e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0, e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0); } }} />)}
        </div> : null}
        </div>
        {!image && <div className="crop-loading" role="status">{pending ? <span className="activity"><BusyWheel />Loading source frame...</span> : "Source frame unavailable"}</div>}
        {image && pending && <span className="frame-pending activity" role="status"><BusyWheel />Updating...</span>}
      </div>
    </div>
    <label className="crop-aspect">Aspect ratio<select aria-label="Crop aspect ratio" value={aspect} onChange={e => chooseAspect(e.target.value)} disabled={disabled}>
      <option value="free">Freeform</option><option value="16:9">16:9 landscape</option><option value="9:16">9:16 portrait</option><option value="1:1">1:1 square</option><option value="4:3">4:3</option><option value="21:9">21:9 ultrawide</option>
    </select></label>
    <div className="crop-numbers">{(["x", "y", "width", "height"] as const).map(key => <label key={key}>{key === "x" ? "Left" : key === "y" ? "Top" : key === "width" ? "Width" : "Height"}
      <input type="number" aria-label={`Crop ${key}`} step={2} min={key === "width" || key === "height" ? 2 : 0} max={key === "x" || key === "width" ? width : height} value={area[key]} disabled={disabled}
        onChange={e => { setAspect("free"); update({ ...area, [key]: Number(e.target.value) }); }} /></label>)}</div>
    <p className="muted fine-print">{area.width} x {area.height} source pixels. Crop is applied before the resolution setting.</p>
  </div>;
}
