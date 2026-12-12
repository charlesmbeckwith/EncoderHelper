import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import PreviewViewer from "./PreviewViewer";
import { emptyPreviewState } from "./PreviewPanel";
import type { PreviewAction, PreviewViewState } from "./types";

export default function PreviewPopout() {
  const [state, setState] = useState(emptyPreviewState);
  const [top, setTop] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    let initializing = true;
    const buffered: Partial<PreviewViewState>[] = [];
    let stop: (() => void) | undefined;
    void listen<Partial<PreviewViewState>>("preview-state", event => {
      if (initializing) buffered.push(event.payload);
      else if (!disposed) setState(previous => ({ ...previous, ...event.payload }));
    }).then(async unlisten => {
      stop = unlisten;
      if (disposed) { unlisten(); return; }
      const saved = await invoke<Partial<PreviewViewState> | null>("get_preview_state");
      if (disposed) return;
      let merged = { ...emptyPreviewState, ...saved };
      for (const change of buffered) merged = { ...merged, ...change };
      setState(merged); initializing = false;
    }).catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; stop?.(); };
  }, []);
  async function onTop() {
    try { await invoke("preview_on_top", { enabled: !top }); setTop(!top); }
    catch (e) { setError(String(e)); }
  }
  function action(value: PreviewAction) { void invoke("preview_action", { action: value }).catch(e => setError(String(e))); }
  return <main className="preview-popout">
    <div className="section-heading"><div><p className="eyebrow">FLOATING PREVIEW</p><h1>{state.sourceName || "Video preview"}</h1></div>
      <div className="button-row"><button aria-pressed={top} onClick={onTop}>Keep on top</button><button onClick={() => { void invoke("preview_window", { open: false }); }}>Dock video</button></div></div>
    <PreviewViewer state={state} onAction={action} />
    {error ? <p className="warn" role="alert">{error}</p> : null}
  </main>;
}
