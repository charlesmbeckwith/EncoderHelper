import { useEffect, useRef, useState } from "react";
import { formatTime } from "./format";
import { BusyWheel } from "./Progress";
import type { PreviewAction, PreviewSample, PreviewViewState } from "./types";

export default function PreviewViewer({ state, onAction }: { state: PreviewViewState; onAction: (action: PreviewAction) => void }) {
  const media = useRef<HTMLDivElement>(null);
  const [playError, setPlayError] = useState("");
  const [full, setFull] = useState(false);
  const [playTime, setPlayTime] = useState(0);
  const wiping = useRef(false);

  useEffect(() => {
    setPlayError(""); setPlayTime(0);
    const videos = Array.from(media.current?.querySelectorAll("video") ?? []);
    for (const video of videos) {
      video.muted = true;
      if (state.paused || !state.looping) video.pause();
      else void video.play().catch(() => { /* Metadata callback retries after the media becomes ready. */ });
    }
    let animation = 0;
    function synchronize() {
      const main = videos[videos.length - 1];
      if (main && Number.isFinite(main.currentTime)) {
        setPlayTime(previous => Math.abs(previous - main.currentTime) > 0.1 ? main.currentTime : previous);
        const duration = Math.min(...videos.map(v => v.duration).filter(d => Number.isFinite(d) && d > 0));
        if (videos.length > 1 && main.currentTime >= duration - 0.035 && !main.paused) {
          for (const video of videos) video.currentTime = 0;
        }
        for (const video of videos) {
          if (video !== main && Number.isFinite(video.duration) && Math.abs(video.currentTime - main.currentTime) > 0.055) video.currentTime = Math.min(main.currentTime, Math.max(0, video.duration - 0.01));
        }
      }
      if (state.looping && !state.paused) animation = requestAnimationFrame(synchronize);
    }
    if (state.looping && !state.paused) animation = requestAnimationFrame(synchronize);
    return () => { cancelAnimationFrame(animation); for (const video of videos) video.pause(); };
  }, [state.current?.video, state.reference?.video, state.composition, state.looping, state.paused]);

  function sample(value: PreviewSample, name: string) {
    return <div className="preview-media">
      {state.looping && value.video ? <video src={value.video} poster={value.image} muted playsInline loop preload="auto" aria-label={`${name} video preview`}
        onLoadedData={e => { if (!state.paused) void e.currentTarget.play().catch(() => setPlayError("Playback is paused. Use Play to start the preview.")); }}
        onError={() => setPlayError("This preview could not play. Switch to Still frame or refresh the preview.")} />
        : <img src={value.image} alt={`${name} encoded preview at ${formatTime(value.seconds, true)}`} />}
    </div>;
  }
  const current = state.current;
  const reference = state.reference;
  const label = current ? `${current.width} x ${current.height} / ${current.label}` : "";
  return <div className={`preview-viewer${full ? " preview-expanded" : ""}`}>
    <div className="preview-time-controls">
      <label>Preview at (seconds)<input type="number" aria-label="Preview at seconds" min={state.start} max={state.end} step={0.1} value={Number(state.seconds.toFixed(3))}
        disabled={state.disabled} onChange={e => onAction({ type: "time", value: Number(e.target.value) })} /></label>
      <label className="line loop-control"><input type="checkbox" checked={state.looping} disabled={state.disabled} onChange={e => onAction({ type: "loop", value: e.target.checked })} /><span>Loop 3 seconds</span></label>
    </div>
    <input className="preview-position" aria-label="Preview position" type="range" min={state.start} max={state.end} step={0.01} value={state.seconds} disabled={state.disabled}
      onChange={e => onAction({ type: "time", value: Number(e.target.value) })} />
    <div className="preview-time-labels"><time>{formatTime(state.seconds, true)}</time><span>{state.looping ? "Up to 3 seconds from here" : "Still frame"}</span></div>

    <div className="preview-actions">
      <button type="button" disabled={!current || state.loading || state.disabled} onClick={() => onAction({ type: "pin" })}>{reference ? "Replace reference" : "Compare / pin preview"}</button>
      {reference ? <button type="button" className="quiet" onClick={() => onAction({ type: "clear" })}>Clear comparison</button> : null}
      <button type="button" className="quiet" disabled={state.disabled} onClick={() => onAction({ type: "refresh" })}>Refresh preview</button>
    </div>
    {reference ? <div className="segmented compare-modes" aria-label="Comparison layout">
      <button aria-pressed={state.composition === "juxtapose"} onClick={() => onAction({ type: "composition", value: "juxtapose" })}>Juxtapose</button>
      <button aria-pressed={state.composition === "superimpose"} onClick={() => onAction({ type: "composition", value: "superimpose" })}>Superimpose</button>
    </div> : null}

    <div className={`preview-surfaces${reference ? ` compare-${state.composition}` : ""}`} ref={media}>
      {!current ? <div className="preview-placeholder" role="status">{state.error ? "Preview unavailable" : state.disabled ? "Preview paused" :
        <span className="activity"><BusyWheel />Preparing your encoded preview...</span>}</div> : reference && state.composition === "superimpose" ? <div className="wipe-stage">
        <div className="wipe-layer">{sample(reference, "Reference")}</div>
        <div className="wipe-layer wipe-current" style={{ clipPath: `inset(0 ${100 - state.reveal}% 0 0)` }}>{sample(current, "Current")}</div>
        <span className="wipe-label label-current">Current</span><span className="wipe-label label-reference">Reference</span>
        <button className="wipe-handle" role="slider" aria-label="Comparison wipe" aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.reveal} style={{ left: `${state.reveal}%` }}
          onPointerDown={e => { wiping.current = true; e.currentTarget.setPointerCapture(e.pointerId); }}
          onPointerMove={e => { if (wiping.current) { const rect = e.currentTarget.parentElement!.getBoundingClientRect(); onAction({ type: "reveal", value: Math.max(0, Math.min(100, (e.clientX - rect.left) / rect.width * 100)) }); } }}
          onPointerUp={e => { wiping.current = false; e.currentTarget.releasePointerCapture(e.pointerId); }} onPointerCancel={() => { wiping.current = false; }}
          onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); onAction({ type: "reveal", value: state.reveal + (e.key === "ArrowLeft" ? -1 : 1) }); } }}><span aria-hidden="true">|</span></button>
      </div> : <>
        {reference ? <figure className="comparison-item">{sample(reference, "Reference")}<figcaption><strong>Reference</strong><time>{formatTime(reference.seconds)}</time></figcaption></figure> : null}
        <figure className="comparison-item">{sample(current, "Current")}<figcaption><strong>{reference ? "Current" : "Encoded preview"}</strong><time>{formatTime(current.seconds)}</time></figcaption></figure>
      </>}
      {state.loading && current ? <div className="preview-updating activity" role="status"><BusyWheel />Updating preview...</div> : null}
    </div>
    {reference && state.composition === "superimpose" ? <label className="reveal-control">Reveal current <span>{Math.round(state.reveal)}%</span>
      <input type="range" aria-label="Comparison reveal" min={0} max={100} step={1} value={state.reveal} onChange={e => onAction({ type: "reveal", value: Number(e.target.value) })} /></label> : null}
    <div className="preview-playback">
      {state.looping && current?.video ? <button onClick={() => onAction({ type: "pause", value: !state.paused })}>{state.paused ? "Play preview" : "Pause preview"}</button> : null}
      {state.looping && current?.video && current.duration > 0 ? <span className="muted activity">
        <span className="loop-wheel" aria-hidden="true" style={{ background: `conic-gradient(var(--accent) ${Math.min(100, playTime / current.duration * 100)}%, var(--border) 0)` }} />
        {playTime.toFixed(1)} / {current.duration.toFixed(1)} s / muted</span> : null}
      <button className="quiet" disabled={!current} onClick={() => setFull(!full)}>{full ? "Exit expanded view" : "Expand preview"}</button>
    </div>
    {reference ? <div className="reference-caption"><span className="badge">Pinned reference</span><p>{reference.label} / {reference.width} x {reference.height} / {formatTime(reference.seconds, true)}</p></div> : null}
    {current ? <p className="preview-caption fine-print">{label}</p> : null}
    {state.error || playError ? <p className="warn preview-error fine-print" role="alert">{state.error || playError}</p> : null}
    <p className="muted fine-print">Encoded with your settings. Short samples can differ from final rate control. HDR is tone-mapped for this SDR display preview.</p>
  </div>;
}
