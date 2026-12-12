import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import CropEditor from "./CropEditor";
import PreviewViewer from "./PreviewViewer";
import type { CropRect, EncodeRequest, PreviewAction, PreviewSample, PreviewViewState, ProcessedPreview, VideoStreamInfo } from "./types";

export const emptyPreviewState: PreviewViewState = { current: null, reference: null, loading: false, error: "", composition: "juxtapose",
  reveal: 50, seconds: 0, start: 0, end: 0, looping: false, paused: false, sourceName: "", disabled: false };

type Props = { request: EncodeRequest; video: VideoStreamInfo; label: string; duration: number; disabled: boolean; onCrop: (crop: CropRect | null) => void };

export default function PreviewPanel({ request, video, label, duration, disabled, onCrop }: Props) {
  const [seconds, setSeconds] = useState(request.start_seconds);
  const [looping, setLooping] = useState(false);
  const [paused, setPaused] = useState(false);
  const [current, setCurrent] = useState<PreviewSample | null>(null);
  const [reference, setReference] = useState<PreviewSample | null>(null);
  const [composition, setComposition] = useState<PreviewViewState["composition"]>("juxtapose");
  const [reveal, setReveal] = useState(50);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [cropOpen, setCropOpen] = useState(false);
  const [sourceImage, setSourceImage] = useState<string | null>(null);
  const [sourcePending, setSourcePending] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const [poppedOut, setPoppedOut] = useState(false);
  const generation = useRef(0);
  const actionHandler = useRef<(action: PreviewAction) => void>(() => {});
  const frame = 1 / (video.fps ?? 25);
  const end = Math.max(request.start_seconds, (request.end_seconds ?? duration) - frame);
  const key = JSON.stringify({ ...request, output_path: "" });

  useEffect(() => { setSeconds(s => Math.max(request.start_seconds, Math.min(end, s))); }, [request.start_seconds, end]);

  useEffect(() => {
    const id = ++generation.current;
    void invoke("cancel_preview").catch(() => {});
    if (disabled) { setLoading(false); return; }
    setLoading(true); setError("");
    const timer = window.setTimeout(() => {
      void invoke<ProcessedPreview>("render_preview", { request: { encode: JSON.parse(key), seconds, looping } })
        .then(result => { if (id === generation.current) setCurrent({ ...result, label }); })
        .catch(e => { if (id === generation.current && !String(e).includes("superseded")) setError(String(e)); })
        .finally(() => { if (id === generation.current) setLoading(false); });
    }, 550);
    return () => { window.clearTimeout(timer); generation.current++; };
  }, [key, seconds, looping, disabled, refresh, label]);

  useEffect(() => () => { void invoke("cancel_preview").catch(() => {}); }, []);

  useEffect(() => {
    if (!cropOpen || disabled) { setSourcePending(false); return; }
    let canceled = false;
    setSourcePending(true);
    setSourceError("");
    const timer = window.setTimeout(() => {
      void invoke<string>("preview_frame", { inputPath: request.input_path, videoIndex: video.index, seconds, maxWidth: 2560 })
        .then(image => { if (!canceled) setSourceImage(image); })
        .catch(e => { if (!canceled) setSourceError(String(e)); })
        .finally(() => { if (!canceled) setSourcePending(false); });
    }, 160);
    return () => { canceled = true; window.clearTimeout(timer); };
  }, [request.input_path, video.index, seconds, cropOpen, disabled]);

  function action(value: PreviewAction) {
    switch (value.type) {
      case "time": if (Number.isFinite(value.value)) setSeconds(Math.min(end, Math.max(request.start_seconds, value.value))); break;
      case "loop": setLooping(value.value); setPaused(false); break;
      case "pause": setPaused(value.value); break;
      case "composition": setComposition(value.value); break;
      case "reveal": setReveal(Math.min(100, Math.max(0, value.value))); break;
      case "pin": if (current && !loading) setReference(current); break;
      case "clear": setReference(null); break;
      case "refresh": setRefresh(value => value + 1); break;
    }
  }
  actionHandler.current = action;
  useEffect(() => {
    let disposed = false;
    const subscriptions = [listen<PreviewAction>("preview-action", event => actionHandler.current(event.payload)),
      listen("preview-closed", () => setPoppedOut(false))];
    for (const subscription of subscriptions) void subscription.then(stop => { if (disposed) stop(); }).catch(e => setError(String(e)));
    return () => { disposed = true; for (const subscription of subscriptions) void subscription.then(stop => stop()).catch(() => {}); };
  }, []);

  const state = useMemo<PreviewViewState>(() => ({ current, reference, composition, reveal, seconds, start: request.start_seconds, end,
    looping, paused, loading, error, sourceName: request.input_path.split(/[\\/]/).pop() ?? "", disabled }),
    [current, reference, composition, reveal, seconds, request.start_seconds, end, looping, paused, loading, error, request.input_path, disabled]);
  const lastPublished = useRef<{ current?: PreviewSample | null; reference?: PreviewSample | null }>({});
  useEffect(() => {
    const { current: sample, reference: pinned, ...controls } = state;
    const payload: Partial<PreviewViewState> = { ...controls };
    if (lastPublished.current.current !== sample) payload.current = sample;
    if (lastPublished.current.reference !== pinned) payload.reference = pinned;
    lastPublished.current = { current: sample, reference: pinned };
    // Send large media assets only when they change; wipe movements send tiny control updates.
    void invoke("publish_preview_state", { payload }).catch(() => {});
  }, [state]);

  async function popOut() {
    try { await invoke("preview_window", { open: !poppedOut }); setPoppedOut(!poppedOut); }
    catch (e) { setError(String(e)); }
  }
  return <aside className="preview-panel card" aria-label="Video preview panel">
    <div className="section-heading preview-heading"><div><p className="eyebrow">BEFORE YOU ENCODE</p><h2>Preview & compare</h2></div>
      <button onClick={popOut}>{poppedOut ? "Dock video" : "Pop out video"}</button></div>
    <button className="crop-toggle" aria-label={cropOpen ? "Done cropping" : request.crop ? "Adjust crop" : "Crop video"} aria-expanded={cropOpen} onClick={() => setCropOpen(!cropOpen)} disabled={disabled}>{cropOpen ? "Done cropping" : request.crop ? "Adjust crop" : "Crop video"}
      <span>{request.crop ? `${request.crop.width} x ${request.crop.height}` : "Full frame"}</span></button>
    {cropOpen && video.width && video.height ? <>
      <CropEditor image={sourceImage} pending={sourcePending} sourceWidth={video.width} sourceHeight={video.height} crop={request.crop} disabled={disabled} onChange={onCrop} />
      {sourceError ? <p className="warn fine-print">{sourceError}</p> : null}
    </> : null}
    <PreviewViewer state={state} onAction={action} />
  </aside>;
}
