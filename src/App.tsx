import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { CropRect, EncodeRequest, EncodeResult, EncodeStatus, ProbeSummary } from "./types";
import TrimEditor from "./TrimEditor";
import PreviewPanel from "./PreviewPanel";
import { presets } from "./presets";
import { formatBytes, formatTime, isEnglish } from "./format";

const idleStatus: EncodeStatus = { running: false, progress: 0, message: "Idle", fps: 0, speed: 0, eta_seconds: null };

export default function App() {
  const [summary, setSummary] = useState<ProbeSummary | null>(null);
  const [outputPath, setOutputPath] = useState("");
  const [videoIndex, setVideoIndex] = useState(0);
  const [audio, setAudio] = useState<number[]>([]);
  const [subtitles, setSubtitles] = useState<number[]>([]);
  const [includeSubtitles, setIncludeSubtitles] = useState(false);
  const [mode, setMode] = useState<EncodeRequest["quality_mode"]>("target_size");
  const [target, setTarget] = useState(70);
  const [resolution, setResolution] = useState(100);
  const [cq, setCq] = useState(17);
  const [preset, setPreset] = useState("p4");
  const [cpuMode, setCpuMode] = useState<EncodeRequest["cpu_mode"]>("balanced");
  const [acceleration, setAcceleration] = useState<EncodeRequest["acceleration"]>("auto");
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [trimOpen, setTrimOpen] = useState(false);
  const [crop, setCrop] = useState<CropRect | null>(null);
  const [presetName, setPresetName] = useState("custom");
  const [loading, setLoading] = useState(false);
  const [encoding, setEncoding] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<EncodeResult | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const [encodeStatus, setEncodeStatus] = useState<EncodeStatus>(idleStatus);
  const [integrationStatus, setIntegrationStatus] = useState("");
  const [registering, setRegistering] = useState(false);
  const startup = useRef(false);
  const busy = loading || encoding;
  const video = summary?.video_streams.find(v => v.index === videoIndex);
  const duration = summary?.duration_seconds ?? 0;
  const encodeRequest = useMemo<EncodeRequest | null>(() => summary ? ({
    input_path: summary.file_path, output_path: outputPath, selected_video_index: videoIndex,
    selected_audio_indexes: audio, selected_subtitle_indexes: subtitles,
    include_subtitles: includeSubtitles, include_english_only_subtitles: true,
    cq, preset, quality_mode: mode, target_percent: target, resolution_percent: resolution,
    start_seconds: start, end_seconds: end, cpu_mode: cpuMode, acceleration, crop
  }) : null, [summary, outputPath, videoIndex, audio, subtitles, includeSubtitles, cq, preset, mode, target, resolution, start, end, cpuMode, acceleration, crop]);

  useEffect(() => {
    if (startup.current) return;
    startup.current = true;
    void invoke<string | null>("get_launch_file").then(path => { if (path) void loadFile(path); })
      .catch(e => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!encoding) return;
    let stopped = false;
    let timer: number;
    async function poll() {
      try {
        const status = await invoke<EncodeStatus>("get_encode_status");
        if (!stopped) setEncodeStatus(status);
      } catch { /* The encode call reports process errors. */ }
      if (!stopped) timer = window.setTimeout(poll, 350);
    }
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [encoding]);

  const estimate = useMemo(() => {
    if (!summary?.size_bytes || duration <= 0) return null;
    const kept = Math.max(0, end - start);
    const bytes = summary.size_bytes * kept / duration * target / 100;
    const selected = summary.audio_streams.filter(s => audio.includes(s.index));
    const audioBps = selected.reduce((total, s) => total + (s.bitrate ?? (s.channels ?? 2) * 192000), 0);
    const videoBps = summary.size_bytes * 8 / duration * target / 100 / 1.015 - audioBps;
    return { bytes, savings: summary.size_bytes - bytes, savedPercent: (1 - bytes / summary.size_bytes) * 100,
      videoBps, audioEstimated: selected.some(s => s.bitrate === null) };
  }, [summary, duration, start, end, target, audio]);

  async function loadFile(path: string) {
    setLoading(true); setError(""); setResult(null); setCopyStatus("");
    try {
      const data = await invoke<ProbeSummary>("probe_media", { inputPath: path });
      setSummary(data); setOutputPath(data.suggested_output);
      setVideoIndex(data.video_streams[0].index);
      const preferred = [...data.audio_streams].sort((a, b) =>
        Number(isEnglish(b.language)) - Number(isEnglish(a.language)) || (b.channels ?? 0) - (a.channels ?? 0));
      setAudio(preferred.length ? [preferred[0].index] : []);
      setSubtitles([]); setIncludeSubtitles(false);
      setStart(0); setEnd(data.duration_seconds ?? 0); setTrimOpen(false);
      setCrop(null);
    } catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  }

  async function selectFile() {
    try {
      const path = await open({ title: "Reencode video", multiple: false,
        filters: [{ name: "Video", extensions: ["mkv", "mp4", "mov", "m4v", "webm", "avi", "ts", "m2ts", "mpg", "mpeg"] }] });
      if (path && !Array.isArray(path)) await loadFile(path);
    } catch (e) { setError(String(e)); }
  }

  async function chooseOutput() {
    try {
      const path = await save({ title: "Save encoded video", defaultPath: outputPath,
        filters: [{ name: "Matroska video", extensions: ["mkv"] }] });
      if (path) setOutputPath(path.toLowerCase().endsWith(".mkv") ? path : `${path}.mkv`);
    } catch (e) { setError(String(e)); }
  }

  async function runEncode() {
    if (!summary || !video || !encodeRequest || encoding) return;
    setError(""); setResult(null); setCopyStatus(""); setCanceling(false);
    setEncodeStatus({ ...idleStatus, running: true, message: "Preparing conversion..." });
    setEncoding(true);
    const request = encodeRequest;
    try {
      const data = await invoke<EncodeResult>("run_encode", { request });
      setResult(data);
      if (!data.success && !data.canceled) setError("Encoding failed. Copy the result below for diagnostics.");
      setEncodeStatus(await invoke<EncodeStatus>("get_encode_status"));
    } catch (e) {
      setError(String(e));
      try { setEncodeStatus(await invoke<EncodeStatus>("get_encode_status")); } catch { /* Preserve original error. */ }
    } finally { setEncoding(false); setCanceling(false); }
  }

  async function cancelEncode() {
    setCanceling(true);
    try { await invoke<boolean>("cancel_encode"); }
    catch (e) { setError(String(e)); setCanceling(false); }
  }

  async function copyResult() {
    if (!result) return;
    const text = ["Result", `Success: ${result.success ? "Yes" : "No"}`, `Canceled: ${result.canceled}`,
      `Pipeline: ${result.pipeline}`, `Output: ${result.output_path}`, "", result.command_line,
      "", "stdout", result.stdout || "(empty)", "", "stderr", result.stderr || "(empty)"].join("\n");
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const area = document.createElement("textarea");
        area.value = text; area.style.position = "fixed"; area.style.left = "-9999px";
        document.body.appendChild(area);
        try { area.select(); if (!document.execCommand("copy")) throw Error("copy failed"); }
        finally { area.remove(); }
      }
      setCopyStatus("Copied");
    } catch { setCopyStatus("Copy failed. Select the diagnostics below."); }
  }

  async function configureMenu(action: "install" | "remove") {
    setRegistering(true);
    try { setIntegrationStatus(await invoke<string>("context_menu", { action })); }
    catch (e) { setIntegrationStatus(String(e)); }
    finally { setRegistering(false); }
  }

  function toggle(index: number, selected: number[], update: (value: number[]) => void) {
    update(selected.includes(index) ? selected.filter(i => i !== index) : [...selected, index]);
  }

  function choosePreset(id: string) {
    setPresetName(id);
    const chosen = presets.find(p => p.id === id);
    if (!chosen) return;
    setMode(chosen.settings.quality_mode); setCq(chosen.settings.cq);
    setTarget(chosen.settings.target_percent); setResolution(chosen.settings.resolution_percent); setPreset(chosen.settings.preset);
  }

  const sizeInvalid = mode === "target_size" && (!estimate || estimate.videoBps < 100000);
  const canEncode = !!video && !!outputPath.trim() && end > start && !sizeInvalid;
  const width = video?.width ? Math.max(2, Math.round((crop?.width ?? video.width) * resolution / 100 / 2) * 2) : null;
  const height = video?.height ? Math.max(2, Math.round((crop?.height ?? video.height) * resolution / 100 / 2) * 2) : null;
  const dvOnly = video?.has_dolby_vision && !video.has_hdr10;
  const filename = summary?.file_path.split(/[\\/]/).pop();

  return (
    <main className="layout">
      <header className="app-header">
        <div><p className="eyebrow">ENCODER HELPER</p><h1>Reencode Video</h1><p className="subtitle">Your cut. Your size. HEVC + MKV.</p></div>
        <button onClick={selectFile} disabled={busy}>{loading ? "Inspecting..." : summary ? "Choose another video" : "Choose video"}</button>
      </header>
      <div className={`editor-layout${summary ? " has-preview" : ""}`}><div className="editor-controls">
      {!summary ? <section className="card empty-state"><h2>Start with a video</h2>
        <p>Choose a file, or open one from Explorer with Reencode Video.</p>
        <button className="primary" onClick={selectFile} disabled={busy}>Browse files</button></section> : (
        <>
          <section className="card source-card">
            <div><h2 className="filename" title={summary.file_path}>{filename}</h2><p className="path">{summary.file_path}</p></div>
            <div className="source-facts"><span>{video?.width} x {video?.height}</span><span>{formatTime(duration)}</span><span>{formatBytes(summary.size_bytes)}</span>
              <span className="badge">{video?.has_hdr10 ? "HDR10" : dvOnly ? `Dolby Vision P${video?.dv_profile ?? "?"}` : "Source color"}</span></div>
          </section>

          <section className="card preset-card">
            <label htmlFor="encoding-preset">Encoding preset</label>
            <select id="encoding-preset" value={presetName} onChange={e => choosePreset(e.target.value)} disabled={busy}>
              <option value="custom">Custom - make it fit</option>
              {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            {presetName !== "custom" ? <>
              <p className="muted fine-print">{presets.find(p => p.id === presetName)?.description}</p>
              <div className="preset-summary"><strong>{width} x {height}</strong><span>{mode === "cq" ? `CQ ${cq}` : `${target}% size target`} / {preset}</span>
                <button className="quiet" disabled={busy} onClick={() => setPresetName("custom")}>Customize preset</button></div>
              {estimate && mode === "target_size" ? <p className="fine-print saving">Estimated output ~{formatBytes(estimate.bytes)} / save ~{formatBytes(estimate.savings)}</p> : null}
            </> : <p className="muted fine-print">Adjust size or quality below. Cropping and trimming work with every preset.</p>}
          </section>
          {presetName === "custom" ? <fieldset className="card conversion-card" disabled={busy}>
            <div className="section-heading"><h2>Make it fit</h2><div className="segmented" aria-label="Encoding goal">
              <button type="button" aria-pressed={mode === "target_size"} onClick={() => setMode("target_size")}>Target size</button>
              <button type="button" aria-pressed={mode === "cq"} onClick={() => setMode("cq")}>Quality (CQ)</button>
            </div></div>
            <div className="size-controls">
              <label className="slider-control"><span>{mode === "target_size" ? "Size of retained footage" : "Constant quality"}<strong>{mode === "target_size" ? `${target}%` : `CQ ${cq}`}</strong></span>
                {mode === "target_size" ? <input aria-label="Target size percent" type="range" min={5} max={100} step={1} value={target} onChange={e => setTarget(Number(e.target.value))} />
                  : <input aria-label="Constant quality" type="range" min={1} max={40} value={cq} onChange={e => setCq(Number(e.target.value))} />}
                <span className="range-ends"><small>{mode === "target_size" ? "Smaller file" : "Higher quality / larger"}</small><small>{mode === "target_size" ? "More room for detail" : "Smaller / more loss"}</small></span>
              </label>
              <label className="slider-control"><span>Resolution<strong>{resolution}%</strong></span>
                <input aria-label="Resolution percent" type="range" min={25} max={100} step={5} value={resolution} onChange={e => setResolution(Number(e.target.value))} />
                <span className="range-ends"><small>Fewer pixels</small><small>{width} x {height}{resolution === 100 ? crop ? " (cropped)" : " (original)" : ""}</small></span>
              </label>
            </div>
            <div className="size-estimate" aria-live="polite">
              <div><span>Original file</span><strong>{formatBytes(summary.size_bytes)}</strong></div>
              <div><span>Estimated output</span><strong>{mode === "target_size" && estimate ? `~${formatBytes(estimate.bytes)}` : "Depends on content"}</strong></div>
              <div className="saving"><span>Space saved, including trim</span><strong>{mode === "target_size" && estimate ? `~${formatBytes(estimate.savings)} (${estimate.savedPercent.toFixed(0)}%)` : "Available after encoding"}</strong></div>
            </div>
            <p className="muted fine-print">{mode === "target_size"
              ? `Approximate VBR target; actual size varies. Includes selected audio and container overhead.${estimate?.audioEstimated ? " Some audio bitrates are estimated." : ""} Reducing resolution at the same target gives fewer pixels more bitrate.`
              : "CQ 17 is the default. Lower values preserve more detail and may make a file larger than the original. CQ cannot predict a file size."}</p>
            {sizeInvalid ? <p className="warn">Increase the target size or deselect audio tracks to leave room for video.</p> : null}
            <p className="muted fine-print">Re-encoding is lossy. Neither size mode nor CQ guarantees unchanged quality.</p>
          </fieldset> : null}

          <section className="card">
            <button className="disclosure-button" aria-expanded={trimOpen} onClick={() => setTrimOpen(!trimOpen)} disabled={busy}>
              <span>{trimOpen ? "Hide trim editor" : "Trim start and end"}</span><span>{formatTime(end - start)} kept {trimOpen ? "-" : "+"}</span>
            </button>
            {trimOpen && duration > 0 ? <TrimEditor key={`${summary.file_path}:${videoIndex}`} path={summary.file_path} videoIndex={videoIndex}
              duration={duration} fps={video?.fps ?? 25} start={start} end={end} disabled={encoding} onChange={(a, b) => { setStart(a); setEnd(b); }} /> : null}
          </section>

          <details className="card advanced">
            <summary>Tracks, speed & source details</summary>
            <fieldset disabled={busy}>
              <div className="settings-grid">
                <label>Acceleration<select value={acceleration} onChange={e => setAcceleration(e.target.value as EncodeRequest["acceleration"])}>
                  <option value="auto">Automatic GPU pipeline</option><option value="cpu">CPU filters + NVENC (compatibility)</option></select></label>
                <label>CPU workers<select value={cpuMode} onChange={e => setCpuMode(e.target.value as EncodeRequest["cpu_mode"])}>
                  <option value="balanced">Balanced (half the logical CPUs)</option><option value="background">Background (quarter)</option><option value="performance">Performance (all)</option></select></label>
                <label>NVENC preset<select value={preset} onChange={e => { setPreset(e.target.value); setPresetName("custom"); }}>
                  <option value="p4">p4 - faster</option><option value="p5">p5 - balanced</option><option value="p6">p6 - slower</option><option value="p7">p7 - most work per frame</option></select></label>
                {summary.video_streams.length > 1 ? <label>Video track<select value={videoIndex} onChange={e => { setVideoIndex(Number(e.target.value)); setCrop(null); }}>
                  {summary.video_streams.map(v => <option key={v.index} value={v.index}>#{v.index} {v.codec_name} {v.width} x {v.height}</option>)}</select></label> : null}
              </div>
              <p className="muted fine-print">Automatic tests GPU decoding and filtering before encoding. CPU workers control decoder and filter threads, not an exact CPU percentage.</p>
              <h3>Audio passthrough</h3><p className="muted fine-print">Selected tracks keep their surround sound and existing Atmos metadata.</p>
              {summary.audio_streams.length === 0 ? <p>No audio in source.</p> : summary.audio_streams.map(s => <label key={s.index} className="line track-row">
                <input type="checkbox" checked={audio.includes(s.index)} onChange={() => toggle(s.index, audio, setAudio)} />
                <span>#{s.index} {s.codec_name} {s.channels ? `${s.channels}ch` : ""} {s.language ? `[${s.language}]` : ""} {s.title}</span></label>)}
              <h3>English subtitles</h3><label className="line track-row"><input type="checkbox" checked={includeSubtitles} onChange={e => setIncludeSubtitles(e.target.checked)} /><span>Include selected English subtitles (off by default)</span></label>
              {includeSubtitles ? summary.subtitle_streams.filter(s => isEnglish(s.language)).map(s => <label key={s.index} className="line track-row">
                <input type="checkbox" checked={subtitles.includes(s.index)} onChange={() => toggle(s.index, subtitles, setSubtitles)} /><span>#{s.index} {s.codec_name} {s.title ?? "English"}</span></label>) : null}
              <h3>Source</h3><p className="muted fine-print">{summary.format_name} / {video?.codec_name} {video?.profile} / {video?.pix_fmt}<br />
                Color: {video?.color_primaries ?? "unspecified"}, {video?.color_transfer ?? "unspecified"}, {video?.color_space ?? "unspecified"}</p>
            </fieldset>
          </details>

          <section className="card output-card">
            {dvOnly ? <p className="warn fine-print">Dolby Vision without HDR10 fallback: converts to SDR using Jellyfin's Dolby Vision filters.</p> : video?.has_hdr10 ? <p className="fine-print">HDR10 source: keep 10-bit HDR video and source color signaling.</p> : null}
            <div className="output-row"><label htmlFor="output-path">Save as</label><input id="output-path" type="text" value={outputPath} disabled={busy} onChange={e => setOutputPath(e.target.value)} /><button onClick={chooseOutput} disabled={busy}>Browse</button></div>
            <div className="encode-actions"><button className="primary" onClick={runEncode} disabled={busy || !canEncode}>{encoding ? "Encoding..." : "Reencode video"}</button>
              <span className="muted fine-print">A new file is created. Your original stays intact.</span></div>
          </section>
        </>
      )}

      {encoding || encodeStatus.message !== "Idle" ? <section className="card encode-progress" aria-label="Encode progress">
        <div className="section-heading"><strong>{canceling ? "Canceling..." : encodeStatus.message}</strong><span>{encodeStatus.progress.toFixed(1)}%</span></div>
        <progress max={100} value={encodeStatus.progress} aria-label="Encoding progress" />
        <div className="progress-footer"><span className="muted">{encodeStatus.fps.toFixed(1)} fps / {encodeStatus.speed.toFixed(2)}x{encodeStatus.eta_seconds !== null ? ` / About ${formatTime(encodeStatus.eta_seconds)} remaining` : ""}</span>
          {encoding ? <button className="danger" onClick={cancelEncode} disabled={canceling}>{canceling ? "Cleaning up..." : "Cancel encode"}</button> : null}</div>
      </section> : null}
      {error ? <section className="card error" role="alert"><h2>Unable to continue</h2><pre>{error}</pre></section> : null}
      {result ? <section className="card result-card">
        <div className="section-heading"><h2>{result.canceled ? "Canceled" : result.success ? "Video ready" : "Encode failed"}</h2><button onClick={copyResult}>Copy Result</button></div>
        {copyStatus ? <p role="status">{copyStatus}</p> : null}
        {result.success ? <p>{formatBytes(result.output_size_bytes)} / {result.output_path}</p> : null}
        <p className="muted">{result.pipeline}</p>
        <details open={!result.success && !result.canceled}><summary>Diagnostics</summary><pre>Success: {result.success ? "Yes" : "No"}{"\n\n"}{result.command_line}{"\n\n"}{result.stderr}</pre></details>
      </section> : null}

      <details className="card integration-card"><summary>Windows right-click shortcut</summary>
        <p className="muted">Add Reencode Video to Explorer and Open With. On Windows 11, look under Show more options.</p>
        <div className="button-row"><button onClick={() => configureMenu("install")} disabled={registering || busy}>Add right-click shortcut</button><button className="quiet" onClick={() => configureMenu("remove")} disabled={registering || busy}>Remove shortcut</button></div>
        {integrationStatus ? <p role="status" className="fine-print">{integrationStatus}</p> : null}
      </details>
      </div>
      {summary && video && encodeRequest ? <PreviewPanel key={`${summary.file_path}:${videoIndex}`} request={encodeRequest} video={video} duration={duration} disabled={busy}
        label={`${presetName === "custom" ? "Custom" : presets.find(p => p.id === presetName)?.name} / ${mode === "cq" ? `CQ ${cq}` : `${target}% size`} / ${resolution}% resolution / ${preset}`}
        onCrop={setCrop} /> : null}
      </div>
    </main>
  );
}
