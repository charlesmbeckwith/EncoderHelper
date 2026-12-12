export type VideoStreamInfo = {
  index: number;
  codec_name: string;
  profile: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  pix_fmt: string | null;
  color_primaries: string | null;
  color_transfer: string | null;
  color_space: string | null;
  color_range: string | null;
  dv_profile: number | null;
  dv_compatibility_id: number | null;
  has_hdr10: boolean;
  has_dolby_vision: boolean;
  language: string | null;
  title: string | null;
};

export type AudioStreamInfo = {
  index: number;
  codec_name: string;
  channels: number | null;
  channel_layout: string | null;
  language: string | null;
  title: string | null;
  bitrate: number | null;
};

export type SubtitleStreamInfo = {
  index: number;
  codec_name: string;
  language: string | null;
  title: string | null;
};

export type ProbeSummary = {
  file_path: string;
  format_name: string | null;
  duration_seconds: number | null;
  size_bytes: number | null;
  bitrate: number | null;
  has_hdr10: boolean;
  has_dolby_vision: boolean;
  video_streams: VideoStreamInfo[];
  audio_streams: AudioStreamInfo[];
  subtitle_streams: SubtitleStreamInfo[];
  suggested_output: string;
};

export type EncodeRequest = {
  input_path: string;
  output_path: string;
  selected_video_index: number;
  selected_audio_indexes: number[];
  selected_subtitle_indexes: number[];
  include_subtitles: boolean;
  include_english_only_subtitles: boolean;
  cq: number;
  preset: string;
  quality_mode: "target_size" | "cq";
  target_percent: number;
  resolution_percent: number;
  start_seconds: number;
  end_seconds: number | null;
  cpu_mode: "performance" | "balanced" | "background";
  acceleration: "auto" | "cpu";
  crop: CropRect | null;
};

export type CropRect = { x: number; y: number; width: number; height: number };

export type ProcessedPreview = {
  image: string;
  video: string | null;
  seconds: number;
  duration: number;
  width: number;
  height: number;
  pipeline: string;
};

export type PreviewSample = ProcessedPreview & { label: string };

export type PreviewViewState = {
  current: PreviewSample | null;
  reference: PreviewSample | null;
  loading: boolean;
  error: string;
  composition: "juxtapose" | "superimpose";
  reveal: number;
  seconds: number;
  start: number;
  end: number;
  looping: boolean;
  paused: boolean;
  sourceName: string;
  disabled: boolean;
};

export type PreviewAction =
  | { type: "time"; value: number }
  | { type: "loop"; value: boolean }
  | { type: "pause"; value: boolean }
  | { type: "composition"; value: PreviewViewState["composition"] }
  | { type: "reveal"; value: number }
  | { type: "pin" | "clear" | "refresh" };

export type EncodeResult = {
  command_line: string;
  stdout: string;
  stderr: string;
  success: boolean;
  canceled: boolean;
  output_path: string;
  output_size_bytes: number | null;
  pipeline: string;
};

export type EncodeStatus = {
  running: boolean;
  progress: number;
  message: string;
  fps: number;
  speed: number;
  eta_seconds: number | null;
};
