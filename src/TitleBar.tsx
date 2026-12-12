import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export default function TitleBar({ preview = false }: { preview?: boolean }) {
  const [error, setError] = useState("");
  async function control(action: string) {
    try { await invoke("window_control", { action }); }
    catch (e) { setError(String(e)); }
  }
  return <div className="app-titlebar">
    <div className="titlebar-drag" data-tauri-drag-region>
      <span className="titlebar-mark" aria-hidden="true">E</span>
      <span data-tauri-drag-region>Encoder Helper{preview ? " / Preview" : ""}</span>
      {error ? <span className="warn" role="status">{error}</span> : null}
    </div>
    <div className="window-controls">
      <button aria-label="Minimize window" title="Minimize" onClick={() => control("minimize")}><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6h10" /></svg></button>
      <button aria-label="Maximize or restore window" title="Maximize / restore" onClick={() => control("maximize")}><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2h8v8H2z" /></svg></button>
      <button className="window-close" aria-label="Close window" title="Close" onClick={() => control("close")}><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8M10 2l-8 8" /></svg></button>
    </div>
  </div>;
}
