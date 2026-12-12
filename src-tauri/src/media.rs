use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex, OnceLock};

#[derive(Debug, Serialize, Clone)]
pub struct VideoStreamInfo {
    pub index: u32,
    pub codec_name: String,
    pub profile: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub pix_fmt: Option<String>,
    pub color_primaries: Option<String>,
    pub color_transfer: Option<String>,
    pub color_space: Option<String>,
    pub color_range: Option<String>,
    pub dv_profile: Option<u32>,
    pub dv_compatibility_id: Option<u32>,
    pub has_dolby_vision: bool,
    pub has_hdr10: bool,
    pub language: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct AudioStreamInfo {
    pub index: u32,
    pub codec_name: String,
    pub channels: Option<u32>,
    pub channel_layout: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub bitrate: Option<u64>,
}

#[derive(Debug, Serialize, Clone)]
pub struct SubtitleStreamInfo {
    pub index: u32,
    pub codec_name: String,
    pub language: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct ProbeSummary {
    pub file_path: String,
    pub format_name: Option<String>,
    pub duration_seconds: Option<f64>,
    pub size_bytes: Option<u64>,
    pub bitrate: Option<u64>,
    pub has_hdr10: bool,
    pub has_dolby_vision: bool,
    pub video_streams: Vec<VideoStreamInfo>,
    pub audio_streams: Vec<AudioStreamInfo>,
    pub subtitle_streams: Vec<SubtitleStreamInfo>,
    pub suggested_output: String,
}

fn text(value: &Value, field: &str) -> Option<String> {
    value.get(field)?.as_str().map(String::from)
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.parse().ok())
}

pub fn is_english(language: Option<&str>) -> bool {
    language
        .map(|s| {
            let s = s.to_ascii_lowercase();
            s == "eng" || s == "en" || s.starts_with("en-") || s.starts_with("en_")
        })
        .unwrap_or(false)
}

pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

pub fn ffmpeg_bin() -> String {
    if let Ok(path) = std::env::var("ENCODER_HELPER_FFMPEG") {
        if !path.trim().is_empty() {
            return path;
        }
    }
    for path in [
        r"C:\Program Files\Jellyfin\Server\ffmpeg.exe",
        "/usr/lib/jellyfin-ffmpeg/ffmpeg",
    ] {
        if Path::new(path).is_file() {
            return path.into();
        }
    }
    "ffmpeg".into()
}

pub fn ffprobe_bin() -> String {
    if let Ok(path) = std::env::var("ENCODER_HELPER_FFPROBE") {
        if !path.trim().is_empty() {
            return path;
        }
    }
    let ffmpeg = PathBuf::from(ffmpeg_bin());
    if let Some(parent) = ffmpeg.parent() {
        let sibling = parent.join(if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        });
        if sibling.is_file() {
            return sibling.to_string_lossy().into_owned();
        }
    }
    "ffprobe".into()
}

pub fn probe(path: &str) -> Result<ProbeSummary, String> {
    if !Path::new(path).is_file() {
        return Err("The input video could not be found.".into());
    }
    let output = command(ffprobe_bin())
        .args([
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            "-i",
            path,
        ])
        .output()
        .map_err(|e| format!("Unable to start ffprobe: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    let parsed: Value = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
    parse_summary(path, &parsed)
}

pub fn parse_summary(path: &str, parsed: &Value) -> Result<ProbeSummary, String> {
    let streams = parsed["streams"]
        .as_array()
        .ok_or("ffprobe returned no streams.")?;
    let format = &parsed["format"];
    let mut videos = Vec::new();
    let mut audios = Vec::new();
    let mut subtitles = Vec::new();
    for s in streams {
        let Some(index) = s["index"].as_u64().and_then(|v| u32::try_from(v).ok()) else {
            continue;
        };
        let codec = text(s, "codec_name").unwrap_or_else(|| "unknown".into());
        let language = text(&s["tags"], "language");
        let title = text(&s["tags"], "title");
        match s["codec_type"].as_str() {
            Some("video") if s["disposition"]["attached_pic"].as_u64() != Some(1) => {
                let dovi = s["side_data_list"].as_array().and_then(|side| {
                    side.iter().find(|item| {
                        item["side_data_type"]
                            .as_str()
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .contains("dovi")
                    })
                });
                let dv_profile = dovi
                    .and_then(|d| d["dv_profile"].as_u64())
                    .map(|v| v as u32);
                let compatibility = dovi
                    .and_then(|d| d["dv_bl_signal_compatibility_id"].as_u64())
                    .map(|v| v as u32);
                let pq = s["color_transfer"] == "smpte2084" && s["color_primaries"] == "bt2020";
                // Profile 5 has an IPT-PQ base, even when the stream carries PQ tags.
                let hdr10 = if dovi.is_some() {
                    matches!(dv_profile, Some(7))
                        || (dv_profile != Some(5) && compatibility == Some(1))
                } else {
                    pq
                };
                videos.push(VideoStreamInfo {
                    index,
                    codec_name: codec,
                    profile: text(s, "profile"),
                    width: s["width"].as_u64().map(|v| v as u32),
                    height: s["height"].as_u64().map(|v| v as u32),
                    fps: s["avg_frame_rate"]
                        .as_str()
                        .or_else(|| s["r_frame_rate"].as_str())
                        .and_then(|ratio| {
                            let (a, b) = ratio.split_once('/')?;
                            let value = a.parse::<f64>().ok()? / b.parse::<f64>().ok()?;
                            (value.is_finite() && value > 0.0).then_some(value)
                        }),
                    pix_fmt: text(s, "pix_fmt"),
                    color_primaries: text(s, "color_primaries"),
                    color_transfer: text(s, "color_transfer"),
                    color_space: text(s, "color_space"),
                    color_range: text(s, "color_range"),
                    dv_profile,
                    dv_compatibility_id: compatibility,
                    has_dolby_vision: dovi.is_some(),
                    has_hdr10: hdr10,
                    language,
                    title,
                });
            }
            Some("audio") => {
                let bitrate = number(&s["bit_rate"])
                    .or_else(|| number(&s["tags"]["BPS"]))
                    .or_else(|| number(&s["tags"]["BPS-eng"]))
                    .or_else(|| {
                        let bytes = number(&s["tags"]["NUMBER_OF_BYTES"])?;
                        let parts: Vec<f64> = s["tags"]["DURATION"]
                            .as_str()?
                            .split(':')
                            .map(str::parse)
                            .collect::<Result<_, _>>()
                            .ok()?;
                        if parts.len() != 3 {
                            return None;
                        }
                        let seconds = parts[0] * 3600.0 + parts[1] * 60.0 + parts[2];
                        (seconds > 0.0).then_some(bytes * 8.0 / seconds)
                    })
                    .map(|v| v as u64);
                audios.push(AudioStreamInfo {
                    index,
                    codec_name: codec,
                    channels: s["channels"].as_u64().map(|v| v as u32),
                    channel_layout: text(s, "channel_layout"),
                    language,
                    title,
                    bitrate,
                });
            }
            Some("subtitle") => subtitles.push(SubtitleStreamInfo {
                index,
                codec_name: codec,
                language,
                title,
            }),
            _ => {}
        }
    }
    if videos.is_empty() {
        return Err("No video stream was found in this file.".into());
    }
    let input = Path::new(path);
    let stem = input.file_stem().unwrap_or_default().to_string_lossy();
    let parent = input.parent().unwrap_or_else(|| Path::new("."));
    let mut output = parent.join(format!("{stem}.encoded.mkv"));
    let mut suffix = 2;
    while output.exists() {
        output = parent.join(format!("{stem}.encoded-{suffix}.mkv"));
        suffix += 1;
    }
    Ok(ProbeSummary {
        file_path: path.into(),
        format_name: text(format, "format_name"),
        duration_seconds: number(&format["duration"]),
        size_bytes: number(&format["size"]).map(|v| v as u64),
        bitrate: number(&format["bit_rate"]).map(|v| v as u64),
        has_hdr10: videos[0].has_hdr10,
        has_dolby_vision: videos[0].has_dolby_vision,
        video_streams: videos,
        audio_streams: audios,
        subtitle_streams: subtitles,
        suggested_output: output.to_string_lossy().into_owned(),
    })
}

pub fn has_filter(name: &str) -> bool {
    static FILTERS: OnceLock<String> = OnceLock::new();
    FILTERS
        .get_or_init(|| {
            command(ffmpeg_bin())
                .args(["-hide_banner", "-filters"])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default()
        })
        .lines()
        .any(|line| line.split_whitespace().nth(1) == Some(name))
}

#[derive(Default)]
pub struct PreviewCache {
    frames: Mutex<HashMap<String, String>>,
    summaries: Mutex<HashMap<String, ProbeSummary>>,
    active: Mutex<usize>,
    ready: Condvar,
}

impl PreviewCache {
    pub fn frame_sized(
        &self,
        path: &str,
        video_index: u32,
        seconds: f64,
        max_width: u32,
    ) -> Result<String, String> {
        if !(160..=4096).contains(&max_width) {
            return Err("Preview width must be between 160 and 4096 pixels.".into());
        }
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid preview time.".into());
        }
        let metadata = std::fs::metadata(path).map_err(|e| e.to_string())?;
        let source_key = format!("{path}|{}|{:?}", metadata.len(), metadata.modified());
        let key = format!("{source_key}|{video_index}|{seconds:.3}|{max_width}");
        if let Some(image) = self.frames.lock().unwrap().get(&key) {
            return Ok(image.clone());
        }
        let mut active = self.active.lock().unwrap();
        while *active >= 2 {
            active = self.ready.wait(active).unwrap();
        }
        *active += 1;
        drop(active);
        let result = self.render(path, &source_key, video_index, seconds, max_width);
        *self.active.lock().unwrap() -= 1;
        self.ready.notify_one();
        if let Ok(image) = &result {
            let mut cache = self.frames.lock().unwrap();
            if cache.len() >= 96 {
                cache.clear();
            }
            cache.insert(key, image.clone());
        }
        result
    }

    fn render(
        &self,
        path: &str,
        source_key: &str,
        video_index: u32,
        seconds: f64,
        max_width: u32,
    ) -> Result<String, String> {
        let cached = self.summaries.lock().unwrap().get(source_key).cloned();
        let summary = if let Some(summary) = cached {
            summary
        } else {
            let summary = probe(path)?;
            let mut cache = self.summaries.lock().unwrap();
            if cache.len() >= 8 {
                cache.clear();
            }
            cache.insert(source_key.into(), summary.clone());
            summary
        };
        let video = summary
            .video_streams
            .iter()
            .find(|s| s.index == video_index)
            .ok_or("Video track not found.")?;
        let mut filter = format!("scale=w=min({max_width}\\,iw):h=-2");
        if video.has_dolby_vision && !video.has_hdr10 {
            if !has_filter("tonemapx") {
                return Err("Dolby Vision previews need Jellyfin FFmpeg with tonemapx.".into());
            }
            filter.push_str(",setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,tonemapx=tonemap=none:desat=0:peak=100:t=bt709:m=bt709:p=bt709:format=yuv420p");
        } else if video.has_hdr10 || video.color_transfer.as_deref() == Some("arib-std-b67") {
            if has_filter("tonemapx") {
                filter.push_str(
                    ",tonemapx=tonemap=bt2390:desat=0:t=bt709:m=bt709:p=bt709:format=yuv420p",
                );
            } else if has_filter("zscale") {
                filter.push_str(",zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p");
            } else {
                return Err("HDR previews need a tone-mapping filter in FFmpeg.".into());
            }
        }
        let frame_duration = 1.0 / video.fps.unwrap_or(25.0);
        let time = seconds
            .min(summary.duration_seconds.unwrap_or(seconds + frame_duration) - frame_duration)
            .max(0.0);
        let output = command(ffmpeg_bin())
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-threads",
                "2",
                "-filter_threads",
                "2",
                "-ss",
                &format!("{time:.4}"),
                "-i",
                path,
                "-map",
                &format!("0:{video_index}"),
                "-an",
                "-sn",
                "-frames:v",
                "1",
                "-vf",
                &filter,
                "-c:v",
                "mjpeg",
                "-threads",
                "1",
                "-q:v",
                "4",
                "-f",
                "image2pipe",
                "pipe:1",
            ])
            .output()
            .map_err(|e| format!("Unable to create preview: {e}"))?;
        if !output.status.success() || output.stdout.is_empty() {
            return Err(format!(
                "Preview unavailable: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        Ok(format!(
            "data:image/jpeg;base64,{}",
            STANDARD.encode(output.stdout)
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile5_is_never_treated_as_hdr10() {
        let json = json!({"streams":[{"index":0,"codec_type":"video","color_transfer":"smpte2084",
            "color_primaries":"bt2020","side_data_list":[{"side_data_type":"DOVI configuration record",
            "dv_profile":5,"dv_bl_signal_compatibility_id":0}]}],"format":{}});
        let s = parse_summary("movie.mkv", &json).unwrap();
        assert!(s.has_dolby_vision);
        assert!(!s.has_hdr10);
        assert_eq!(s.video_streams[0].dv_profile, Some(5));
    }

    #[test]
    fn audio_size_uses_matroska_bps_tag() {
        let s = parse_summary(
            "movie.mkv",
            &json!({"streams":[{"index":0,"codec_type":"video"},
            {"index":1,"codec_type":"audio","tags":{"BPS":"640000"}}],"format":{}}),
        )
        .unwrap();
        assert_eq!(s.audio_streams[0].bitrate, Some(640000));
    }

    #[test]
    #[ignore = "requires ENCODER_HELPER_TEST_MEDIA"]
    fn larger_crop_preview_has_its_own_cache_entry_without_upscaling_source() {
        let source = std::env::var("ENCODER_HELPER_TEST_MEDIA").unwrap();
        let cache = PreviewCache::default();
        let small = cache.frame_sized(&source, 0, 1.0, 640).unwrap();
        let large = cache.frame_sized(&source, 0, 1.0, 2560).unwrap();
        assert_ne!(small, large);
        let folder = tempfile::tempdir().unwrap();
        for (name, encoded, expected_width) in [
            ("small.jpg", small, 640),
            ("large.jpg", large.clone(), 1280),
        ] {
            let path = folder.path().join(name);
            std::fs::write(
                &path,
                STANDARD
                    .decode(encoded.strip_prefix("data:image/jpeg;base64,").unwrap())
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                probe(&path.to_string_lossy()).unwrap().video_streams[0].width,
                Some(expected_width)
            );
        }
        assert_eq!(cache.frame_sized(&source, 0, 1.0, 2560).unwrap(), large);
        assert!(cache.frame_sized(&source, 0, 1.0, 5000).is_err());
    }
}
