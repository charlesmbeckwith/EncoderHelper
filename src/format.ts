export function formatTime(seconds: number | null, precise = false): string {
  if (seconds === null || !Number.isFinite(seconds)) return "Unknown";
  const milliseconds = Math.round(Math.max(0, seconds) * 1000);
  const value = milliseconds / 1000;
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  const s = Math.floor(value % 60);
  const base = `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return precise ? `${base}.${String(milliseconds % 1000).padStart(3, "0")}` : base;
}

export function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "Unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = Math.max(0, value);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${size.toFixed(unit > 0 ? 2 : 0)} ${units[unit]}`;
}

export function isEnglish(language: string | null): boolean {
  return /^(eng|en|en[-_].*)$/i.test(language ?? "");
}
