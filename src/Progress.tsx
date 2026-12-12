import { formatBytes, formatTime } from "./format";
import type { EncodeStatus } from "./types";

export function BusyWheel() {
  return <span className="busy-wheel" aria-hidden="true" />;
}

function SpectrumBar({ percent, label, live = false }: { percent: number; label: string; live?: boolean }) {
  const value = Math.min(100, Math.max(0, percent));
  return <div className="spectrum" role={live ? "progressbar" : "meter"} aria-label={label}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(value.toFixed(1))}>
    <div className="spectrum-track">
      <div className="spectrum-fill" style={{ width: `${value}%` }} />
    </div>
    {value > 0 && value < 100 && <span className="spectrum-edge" style={{ left: `${value}%` }} />}
  </div>;
}

export function SizeComparison({ original, output, estimated = false }: {
  original: number | null; output: number | null; estimated?: boolean;
}) {
  const difference = original && output !== null ? original - output : null;
  const percent = difference !== null && original ? difference / original * 100 : null;
  const larger = difference !== null && difference < 0;
  const prefix = estimated ? "~" : "";
  return <div className="size-estimate" aria-live="polite">
    <div className="readouts">
      <div><span>Original file</span><strong>{formatBytes(original)}</strong></div>
      <div><span>{estimated ? "Estimated output" : "Output file"}</span>
        {output === null ? <small>{estimated ? "Depends on content" : "Unknown"}</small>
          : <strong>{prefix}{formatBytes(output)}</strong>}</div>
      <div className={larger ? "warn" : "saving"}><span>{larger ? "Size increase" : estimated ? "Est. savings" : "Space saved"}</span>
        {difference === null ? <small>{estimated ? "Available after encoding" : "Unknown"}</small> :
          <strong>{prefix}{formatBytes(Math.abs(difference))}</strong>}</div>
    </div>
    {percent !== null && <div className="size-meter">
      {!larger && <SpectrumBar percent={percent} label={estimated ? "Estimated space saved" : "Actual space saved"} />}
      <span className={larger ? "warn" : "saving"}>{Math.abs(percent).toFixed(1)}% {larger ? "larger" : "saved"}</span>
    </div>}
  </div>;
}

export function EncodeMonitor({ status, canceling, onCancel }: {
  status: EncodeStatus; canceling: boolean; onCancel: () => void;
}) {
  const waiting = status.progress === 0 && !status.fps;
  return <section className="encode-monitor" aria-label="Encode progress">
    <div className="readouts">
      <div><span>Encoded</span><strong>{status.progress.toFixed(1)}<small> %</small></strong></div>
      <div><span>Estimated remaining</span><strong>{status.eta_seconds === null ? "Estimating" : formatTime(status.eta_seconds)}</strong></div>
      <div><span>Encoding speed</span><strong>{status.fps.toFixed(1)}<small> fps / {status.speed.toFixed(2)}x</small></strong></div>
    </div>
    <SpectrumBar percent={status.progress} label="Encoding progress" live />
    <div className="progress-footer">
      <span className="activity" role="status">{(waiting || canceling) && <BusyWheel />}
        {canceling ? "Canceling and removing partial output..." : status.message}</span>
      <button className="danger" onClick={onCancel} disabled={canceling || !status.running}>{canceling ? "Cleaning up..." : "Cancel encode"}</button>
    </div>
  </section>;
}
