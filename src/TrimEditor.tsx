import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatTime } from "./format";
import { BusyWheel } from "./Progress";

type Props = {
  path: string;
  videoIndex: number;
  duration: number;
  fps: number;
  start: number;
  end: number;
  disabled: boolean;
  onChange: (start: number, end: number) => void;
};

function useFrame(path: string, videoIndex: number, seconds: number, disabled: boolean) {
  const [frame, setFrame] = useState<{ image: string; seconds: number } | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const latest = useRef<null | { path: string; videoIndex: number; seconds: number }>(null);
  const generation = useRef(0);
  useEffect(() => {
    const id = ++generation.current;
    latest.current = null;
    if (disabled) { setPending(false); return; }
    setPending(true);
    const timer = window.setTimeout(() => {
      latest.current = { path, videoIndex, seconds };
      async function drain() {
        if (busy.current) return;
        busy.current = true;
        while (latest.current) {
          const request = latest.current;
          latest.current = null;
          const current = generation.current;
          try {
            const image = await invoke<string>("preview_frame", {
              inputPath: request.path, videoIndex: request.videoIndex, seconds: request.seconds
            });
            if (current === generation.current) {
              setFrame({ image, seconds: request.seconds });
              setError("");
            }
          } catch (e) {
            if (current === generation.current) setError(String(e));
          } finally {
            if (current === generation.current) setPending(false);
          }
        }
        busy.current = false;
      }
      void drain();
    }, 120);
    return () => {
      window.clearTimeout(timer);
      if (generation.current === id) generation.current++;
    };
  }, [path, videoIndex, seconds, disabled]);
  return { frame, error, pending };
}

export default function TrimEditor({ path, videoIndex, duration, fps, start, end, disabled, onChange }: Props) {
  const [thumbnails, setThumbnails] = useState<(string | null)[]>(Array(10).fill(null));
  const [thumbnailError, setThumbnailError] = useState("");
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ which: "start" | "end"; x: number; y: number; time: number } | null>(null);
  const [scrubSpeed, setScrubSpeed] = useState<number | null>(null);
  const first = useFrame(path, videoIndex, start, disabled);
  const frameDuration = 1 / fps;
  const last = useFrame(path, videoIndex, Math.max(start, end - frameDuration), disabled);

  useEffect(() => {
    if (disabled) return;
    let canceled = false;
    let next = 0;
    setThumbnails(Array(10).fill(null));
    setThumbnailError("");
    async function worker() {
      while (!canceled && next < 10) {
        const i = next++;
        try {
          const image = await invoke<string>("preview_frame", {
            inputPath: path, videoIndex, seconds: Math.max(0, (duration - 0.05) * i / 9)
          });
          if (!canceled) setThumbnails(previous => previous.map((old, index) => index === i ? image : old));
        } catch (e) {
          if (!canceled) setThumbnailError(String(e));
          break;
        }
      }
    }
    // Two short decoder jobs at a time, never one per thumbnail.
    void worker(); void worker();
    return () => { canceled = true; };
  }, [path, videoIndex, duration, disabled]);

  const left = start / duration * 100;
  const right = end / duration * 100;
  function change(which: "start" | "end", value: number) {
    if (disabled || !Number.isFinite(value)) return;
    if (which === "start") onChange(Math.max(0, Math.min(end - frameDuration, value)), end);
    else onChange(start, Math.min(duration, Math.max(start + frameDuration, value)));
  }

  return (
    <div className="trim-editor">
      <div className="section-heading">
        <div><h2>Trim video</h2><p className="muted">Drag either yellow handle. Its preview follows the cut.</p></div>
        <button type="button" className="quiet" disabled={disabled} onClick={() => onChange(0, duration)}>Reset</button>
      </div>
      <div className="cut-previews">
        {([{ title: "First frame", value: start, preview: first }, { title: "Last frame", value: end, preview: last }]).map(item => (
          <figure key={item.title} className="cut-preview">
            <div className="frame-image">
              {item.preview.frame ? <img src={item.preview.frame.image} alt={`${item.title} at ${formatTime(item.preview.frame.seconds, true)}`} />
                : <span className="activity">{item.preview.pending ? <><BusyWheel />Loading frame...</> : "Preview unavailable"}</span>}
              {item.preview.pending && item.preview.frame ? <span className="frame-pending activity"><BusyWheel />Updating...</span> : null}
            </div>
            <figcaption><span>{item.title}</span><time>{formatTime(item.value, true)}</time></figcaption>
          </figure>
        ))}
      </div>
      <div className="filmstrip" ref={track}>
        <div className="thumbnail-track" aria-hidden="true">
          {thumbnails.map((image, i) => <div key={i}>{image ? <img src={image} alt="" /> : <span />}</div>)}
        </div>
        <div className="trim-dim" style={{ left: 0, width: `${left}%` }} />
        <div className="trim-dim" style={{ left: `${right}%`, right: 0 }} />
        <div className="trim-selection" style={{ left: `${left}%`, width: `${right - left}%` }} />
        {(["start", "end"] as const).map(which => (
          <button key={which} type="button" className={`trim-handle ${which}`} role="slider"
            aria-label={`Trim ${which}`} aria-valuemin={which === "start" ? 0 : start + frameDuration}
            aria-valuemax={which === "end" ? duration : end - frameDuration} aria-valuenow={which === "start" ? start : end}
            aria-valuetext={formatTime(which === "start" ? start : end, true)} disabled={disabled}
            style={{ left: `${which === "start" ? left : right}%` }}
            onPointerDown={event => {
              if (event.button !== 0) return;
              drag.current = { which, x: event.clientX, y: event.clientY, time: which === "start" ? start : end };
              setScrubSpeed(1);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              const current = drag.current;
              if (!current || current.which !== which) return;
              const up = Math.max(0, current.y - event.clientY);
              const speed = up >= 240 ? 0.02 : up >= 160 ? 0.05 : up >= 100 ? 0.1 : up >= 50 ? 0.25 : up >= 25 ? 0.5 : 1;
              const delta = (event.clientX - current.x) / track.current!.getBoundingClientRect().width * duration * speed;
              current.x = event.clientX;
              current.time = Math.min(which === "start" ? end - frameDuration : duration,
                Math.max(which === "start" ? 0 : start + frameDuration, current.time + delta));
              setScrubSpeed(speed);
              change(which, Math.round(current.time / frameDuration) * frameDuration);
            }}
            onPointerUp={event => { drag.current = null; setScrubSpeed(null); event.currentTarget.releasePointerCapture(event.pointerId); }}
            onPointerCancel={() => { drag.current = null; setScrubSpeed(null); }}
            onLostPointerCapture={() => { drag.current = null; setScrubSpeed(null); }}
            onKeyDown={event => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const value = which === "start" ? start : end;
              change(which, event.key === "Home" ? 0 : event.key === "End" ? duration : value + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 1 : frameDuration));
            }}><span aria-hidden="true" /></button>
        ))}
      </div>
      <div className="timeline-times"><span>{formatTime(0)}</span><strong>Keep {formatTime(end - start, true)}</strong><span>{formatTime(duration)}</span></div>
      <p className="scrub-hint fine-print" role="status">{scrubSpeed !== null
        ? `${scrubSpeed === 1 ? "Full-speed" : "Fine"} scrubbing / ${Math.round(scrubSpeed * 100)}% speed - lift the pointer higher for more precision.`
        : "For precise cuts, keep holding a yellow handle and move the pointer upward to slow scrubbing."}</p>
      <div className="trim-fields">
        <label>Start (seconds)<input type="number" min={0} max={end - frameDuration} step={frameDuration} value={Number(start.toFixed(3))} disabled={disabled} onChange={e => change("start", Number(e.target.value))} /></label>
        <label>End (seconds)<input type="number" min={start + frameDuration} max={duration} step={frameDuration} value={Number(end.toFixed(3))} disabled={disabled} onChange={e => change("end", Number(e.target.value))} /></label>
      </div>
      {first.error || last.error || thumbnailError ? <p className="warn preview-error">{first.error || last.error || thumbnailError}</p> : null}
      <p className="muted fine-print">Previews are still frames, refreshed as you drag. HDR previews use SDR tone mapping for display.</p>
    </div>
  );
}
