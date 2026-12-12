use crate::media::{self, ProbeSummary, VideoStreamInfo};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct EncodeRequest {
    pub input_path: String,
    pub output_path: String,
    pub selected_video_index: u32,
    pub selected_audio_indexes: Vec<u32>,
    pub selected_subtitle_indexes: Vec<u32>,
    pub include_subtitles: bool,
    pub include_english_only_subtitles: bool,
    pub cq: u8,
    pub preset: String,
    pub quality_mode: String,
    pub target_percent: f64,
    pub resolution_percent: f64,
    pub start_seconds: f64,
    pub end_seconds: Option<f64>,
    pub cpu_mode: String,
    pub acceleration: String,
    #[serde(default)]
    pub crop: Option<CropRect>,
}

#[derive(Debug, Serialize)]
pub struct EncodeResult {
    pub command_line: String,
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
    pub canceled: bool,
    pub output_path: String,
    pub output_size_bytes: Option<u64>,
    pub pipeline: String,
}

#[derive(Debug, Serialize, Clone, Default)]
pub struct EncodeStatus {
    pub running: bool,
    pub progress: f64,
    pub message: String,
    pub fps: f64,
    pub speed: f64,
    pub eta_seconds: Option<f64>,
}

#[derive(Default)]
pub struct Runtime {
    transition: Mutex<()>,
    committed: AtomicBool,
    running: AtomicBool,
    canceled: AtomicBool,
    status: Mutex<EncodeStatus>,
    external_cancel: Option<Arc<AtomicBool>>,
}

impl Runtime {
    pub fn with_cancel(cancel: Arc<AtomicBool>) -> Self {
        Self {
            external_cancel: Some(cancel),
            ..Default::default()
        }
    }
    pub fn is_canceled(&self) -> bool {
        self.canceled.load(Ordering::SeqCst)
            || self
                .external_cancel
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::SeqCst))
    }
    pub fn status(&self) -> EncodeStatus {
        self.status.lock().unwrap().clone()
    }
    pub fn cancel(&self) -> bool {
        let _transition = self.transition.lock().unwrap();
        if !self.running.load(Ordering::SeqCst) || self.committed.load(Ordering::SeqCst) {
            return false;
        }
        self.canceled.store(true, Ordering::SeqCst);
        self.status.lock().unwrap().message = "Canceling and removing partial output...".into();
        true
    }
    fn message(&self, text: &str) {
        self.status.lock().unwrap().message = text.into();
    }
    fn check_cancel(&self) -> Result<(), String> {
        if self.is_canceled() {
            Err("Encoding canceled.".into())
        } else {
            Ok(())
        }
    }
}

pub fn audio_bitrate(summary: &ProbeSummary, indexes: &[u32]) -> u64 {
    summary
        .audio_streams
        .iter()
        .filter(|s| indexes.contains(&s.index))
        .map(|s| {
            s.bitrate
                .unwrap_or(s.channels.unwrap_or(2) as u64 * 192_000)
        })
        .sum()
}

pub fn target_bitrate(
    source_bytes: u64,
    source_duration: f64,
    percent: f64,
    audio_bps: u64,
) -> Result<u64, String> {
    let video =
        source_bytes as f64 * 8.0 / source_duration * percent / 100.0 / 1.015 - audio_bps as f64;
    if !video.is_finite() || video < 100_000.0 {
        return Err("Selected audio leaves too little room for video at this size. Raise the target or remove an audio track.".into());
    }
    Ok(video.round() as u64)
}

fn clip_duration(request: &EncodeRequest, summary: &ProbeSummary) -> Result<f64, String> {
    let duration = summary
        .duration_seconds
        .filter(|d| d.is_finite() && *d > 0.0)
        .ok_or("This file has no usable duration for trimming.")?;
    let end = request.end_seconds.unwrap_or(duration);
    let frame_duration = 1.0
        / summary
            .video_streams
            .iter()
            .find(|video| video.index == request.selected_video_index)
            .and_then(|video| video.fps)
            .unwrap_or(25.0);
    if !request.start_seconds.is_finite()
        || !end.is_finite()
        || request.start_seconds < 0.0
        || end > duration + 0.05
        || end - request.start_seconds + 0.000001 < frame_duration
    {
        return Err("Choose a start and end within the video, at least one frame apart.".into());
    }
    Ok(end.min(duration) - request.start_seconds)
}

fn dimensions(
    video: &VideoStreamInfo,
    percent: f64,
    crop: Option<&CropRect>,
) -> Result<(u32, u32), String> {
    let width = crop
        .map(|c| c.width)
        .or(video.width)
        .ok_or("Unknown source width.")?;
    let height = crop
        .map(|c| c.height)
        .or(video.height)
        .ok_or("Unknown source height.")?;
    let w = (((width as f64 * percent / 100.0 / 2.0).round() as u32) * 2).max(2);
    let h = (((height as f64 * percent / 100.0 / 2.0).round() as u32) * 2).max(2);
    Ok((w, h))
}

fn threads(mode: &str) -> usize {
    let available = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(4);
    match mode {
        "background" => (available / 4).max(1),
        "balanced" => (available / 2).max(1),
        _ => available,
    }
}

fn validate(request: &EncodeRequest, summary: &ProbeSummary) -> Result<(), String> {
    let video = summary
        .video_streams
        .iter()
        .find(|v| v.index == request.selected_video_index)
        .ok_or("Selected video track does not exist.")?;
    if let Some(crop) = &request.crop {
        if crop.width < 2
            || crop.height < 2
            || [crop.x, crop.y, crop.width, crop.height]
                .iter()
                .any(|v| v % 2 != 0)
            || crop
                .x
                .checked_add(crop.width)
                .is_none_or(|right| right > video.width.unwrap_or(0))
            || crop
                .y
                .checked_add(crop.height)
                .is_none_or(|bottom| bottom > video.height.unwrap_or(0))
        {
            return Err(
                "Crop must stay within the source and use even pixel coordinates and dimensions."
                    .into(),
            );
        }
    }
    if !(1..=40).contains(&request.cq)
        || !["p4", "p5", "p6", "p7"].contains(&request.preset.as_str())
    {
        return Err("Invalid NVENC quality or preset.".into());
    }
    if !["cq", "target_size"].contains(&request.quality_mode.as_str())
        || !["auto", "cpu"].contains(&request.acceleration.as_str())
        || !["performance", "balanced", "background"].contains(&request.cpu_mode.as_str())
    {
        return Err("Invalid encoding mode.".into());
    }
    if !request.target_percent.is_finite()
        || !(5.0..=100.0).contains(&request.target_percent)
        || !request.resolution_percent.is_finite()
        || !(25.0..=100.0).contains(&request.resolution_percent)
    {
        return Err("Invalid size or resolution percentage.".into());
    }
    for index in &request.selected_audio_indexes {
        if !summary.audio_streams.iter().any(|s| s.index == *index) {
            return Err("Selected audio track does not exist.".into());
        }
    }
    for index in &request.selected_subtitle_indexes {
        let s = summary
            .subtitle_streams
            .iter()
            .find(|s| s.index == *index)
            .ok_or("Selected subtitle track does not exist.")?;
        if request.include_subtitles
            && request.include_english_only_subtitles
            && !media::is_english(s.language.as_deref())
        {
            return Err("Only English subtitle tracks can be selected.".into());
        }
    }
    Ok(())
}

fn build_args(
    request: &EncodeRequest,
    summary: &ProbeSummary,
    gpu: bool,
    output: &Path,
    preflight: bool,
) -> Result<Vec<String>, String> {
    let video = summary
        .video_streams
        .iter()
        .find(|s| s.index == request.selected_video_index)
        .ok_or("Selected video track does not exist.")?;
    let duration = clip_duration(request, summary)?;
    let (w, h) = dimensions(video, request.resolution_percent, request.crop.as_ref())?;
    let dv_only = video.has_dolby_vision && !video.has_hdr10;
    let budget = threads(&request.cpu_mode);
    let decoder_threads = (budget / 4).max(1);
    let filter_threads = budget.saturating_sub(decoder_threads).max(1).to_string();
    let mut args: Vec<String> = [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-loglevel",
        "warning",
        "-nostats",
        "-progress",
        "pipe:2",
        "-filter_threads",
        &filter_threads,
    ]
    .into_iter()
    .map(String::from)
    .collect();
    if gpu {
        args.extend([
            "-hwaccel".into(),
            "cuda".into(),
            "-hwaccel_output_format".into(),
            "cuda".into(),
        ]);
    }
    args.extend([
        "-threads".into(),
        if gpu {
            "1".into()
        } else {
            decoder_threads.to_string()
        },
        "-ss".into(),
        format!("{:.6}", request.start_seconds),
        "-i".into(),
        request.input_path.clone(),
        // Discard stream-copy audio preroll after the fast input seek.
        "-ss".into(),
        "0".into(),
        "-t".into(),
        format!("{duration:.6}"),
        "-map".into(),
        format!("0:{}", video.index),
    ]);
    if !preflight {
        for index in &request.selected_audio_indexes {
            args.extend(["-map".into(), format!("0:{index}")]);
        }
        if request.include_subtitles {
            for index in &request.selected_subtitle_indexes {
                args.extend(["-map".into(), format!("0:{index}")]);
            }
        } else {
            args.push("-sn".into());
        }
    } else {
        args.extend(["-an".into(), "-sn".into()]);
    }
    args.extend([
        "-map_metadata".into(),
        "-1".into(),
        "-map_chapters".into(),
        "-1".into(),
    ]);
    let mut filters = Vec::new();
    if let Some(crop) = &request.crop {
        if gpu {
            // This Jellyfin build has no crop_cuda; crop on CPU between two GPU transfers.
            let format = if video
                .pix_fmt
                .as_deref()
                .is_some_and(|f| f.contains("10") || f.contains("12"))
            {
                "p010le"
            } else {
                "nv12"
            };
            filters.push(format!(
                "hwdownload,format={format},crop={}:{}:{}:{},hwupload_cuda",
                crop.width, crop.height, crop.x, crop.y
            ));
        } else {
            filters.push(format!(
                "crop={}:{}:{}:{}",
                crop.width, crop.height, crop.x, crop.y
            ));
        }
    }
    if dv_only {
        if !media::has_filter(if gpu { "tonemap_cuda" } else { "tonemapx" }) {
            return Err("Dolby Vision needs Jellyfin FFmpeg with tonemap_cuda or tonemapx. Color retagging is not a conversion.".into());
        }
        filters.push(
            "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc".to_string(),
        );
        if gpu {
            filters.push("tonemap_cuda=tonemap=none:desat=0:peak=100:t=bt709:m=bt709:p=bt709:format=p010le:apply_dovi=1".into());
        } else {
            // Reduce pixels before the CPU filter; retain the user's working Jellyfin color transform.
            filters.insert(
                if request.crop.is_some() { 1 } else { 0 },
                format!("scale={w}:{h}:flags=lanczos"),
            );
            filters.push("tonemapx=tonemap=none:desat=0:peak=100:t=bt709:m=bt709:p=bt709:format=yuv420p10le:apply_dovi=1".into());
        }
    }
    if gpu {
        filters.push(format!(
            "scale_cuda={w}:{h}:format=p010le:interp_algo=lanczos"
        ));
    } else if !dv_only {
        filters.push(format!("scale={w}:{h}:flags=lanczos"));
    }
    args.extend([
        "-vf".into(),
        filters.join(","),
        "-c:v".into(),
        "hevc_nvenc".into(),
        "-profile:v".into(),
        "main10".into(),
        "-preset".into(),
        request.preset.clone(),
        "-rc".into(),
        "vbr".into(),
    ]);
    if !gpu {
        args.extend(["-pix_fmt".into(), "p010le".into()]);
    }
    if request.quality_mode == "cq" {
        args.extend([
            "-cq".into(),
            request.cq.to_string(),
            "-b:v".into(),
            "0".into(),
        ]);
    } else {
        let bitrate = target_bitrate(
            summary.size_bytes.ok_or("Unknown input size.")?,
            summary.duration_seconds.unwrap_or(0.0),
            request.target_percent,
            audio_bitrate(summary, &request.selected_audio_indexes),
        )?;
        args.extend([
            "-b:v".into(),
            bitrate.to_string(),
            "-maxrate".into(),
            (bitrate * 2).to_string(),
            "-bufsize".into(),
            (bitrate * 4).to_string(),
            "-multipass".into(),
            "qres".into(),
        ]);
    }
    if dv_only {
        args.extend([
            "-color_primaries".into(),
            "bt709".into(),
            "-color_trc".into(),
            "bt709".into(),
            "-colorspace".into(),
            "bt709".into(),
        ]);
    } else {
        for (flag, tag) in [
            ("-color_primaries", &video.color_primaries),
            ("-color_trc", &video.color_transfer),
            ("-colorspace", &video.color_space),
            ("-color_range", &video.color_range),
        ] {
            if let Some(value) = tag {
                args.extend([flag.into(), value.clone()]);
            }
        }
    }
    if preflight {
        args.extend([
            "-frames:v".into(),
            "2".into(),
            "-f".into(),
            "null".into(),
            "-".into(),
        ]);
    } else {
        for (output_index, source_index) in request.selected_audio_indexes.iter().enumerate() {
            let track = summary
                .audio_streams
                .iter()
                .find(|s| s.index == *source_index)
                .unwrap();
            for (key, value) in [("language", &track.language), ("title", &track.title)] {
                if let Some(value) = value {
                    args.extend([
                        format!("-metadata:s:a:{output_index}"),
                        format!("{key}={value}"),
                    ]);
                }
            }
            args.extend([
                format!("-disposition:a:{output_index}"),
                if output_index == 0 {
                    "default".into()
                } else {
                    "0".into()
                },
            ]);
        }
        if request.include_subtitles {
            for (output_index, source_index) in request.selected_subtitle_indexes.iter().enumerate()
            {
                let track = summary
                    .subtitle_streams
                    .iter()
                    .find(|s| s.index == *source_index)
                    .unwrap();
                for (key, value) in [("language", &track.language), ("title", &track.title)] {
                    if let Some(value) = value {
                        args.extend([
                            format!("-metadata:s:s:{output_index}"),
                            format!("{key}={value}"),
                        ]);
                    }
                }
            }
        }
        args.extend([
            "-c:a".into(),
            "copy".into(),
            "-c:s".into(),
            "copy".into(),
            "-disposition:s".into(),
            "0".into(),
            "-max_muxing_queue_size".into(),
            "2048".into(),
            "-f".into(),
            "matroska".into(),
            output.to_string_lossy().into_owned(),
        ]);
    }
    Ok(args)
}

fn display_command(program: &str, args: &[String]) -> String {
    std::iter::once(program.to_string())
        .chain(args.iter().cloned())
        .map(|v| {
            if v.chars().any(|c| c.is_whitespace() || c == '"') {
                format!("\"{}\"", v.replace('"', "\\\""))
            } else {
                v
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

struct ProcessOutput {
    success: bool,
    stderr: String,
    command: String,
}

fn execute(
    args: &[String],
    duration: f64,
    runtime: &Runtime,
    preflight: bool,
) -> Result<ProcessOutput, String> {
    runtime.check_cancel()?;
    let program = media::ffmpeg_bin();
    let mut child = media::command(&program)
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Unable to start FFmpeg: {e}"))?;
    let pipe = child
        .stderr
        .take()
        .ok_or("Unable to capture FFmpeg output.")?;
    let result = std::thread::scope(|scope| {
        let reader = scope.spawn(move || {
            let mut log = String::new();
            for line in BufReader::new(pipe).lines() {
                let line = match line {
                    Ok(line) => line,
                    Err(e) => {
                        log.push_str(&e.to_string());
                        break;
                    }
                };
                // Keep bounded diagnostics, including the latest error.
                if log.len() > 1_000_000 {
                    let cut = log
                        .char_indices()
                        .find(|(i, _)| *i >= 200_000)
                        .map(|(i, _)| i)
                        .unwrap_or(0);
                    log.drain(..cut);
                }
                log.push_str(&line);
                log.push('\n');
                if preflight {
                    continue;
                }
                let Some((key, value)) = line.split_once('=') else {
                    continue;
                };
                let mut status = runtime.status.lock().unwrap();
                match key {
                    "out_time_us" => {
                        if let Ok(us) = value.parse::<f64>() {
                            let seconds = (us / 1_000_000.0).max(0.0);
                            status.progress = (seconds / duration * 100.0).clamp(0.0, 99.9);
                            if status.speed > 0.0 {
                                status.eta_seconds =
                                    Some(((duration - seconds) / status.speed).max(0.0));
                            }
                        }
                    }
                    "fps" => status.fps = value.parse().unwrap_or(0.0),
                    "speed" => status.speed = value.trim_end_matches('x').parse().unwrap_or(0.0),
                    _ => {}
                }
            }
            log
        });
        let started = Instant::now();
        let exit = loop {
            if runtime.is_canceled() || (preflight && started.elapsed() > Duration::from_secs(30)) {
                let _ = child.kill();
                break child.wait();
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => std::thread::sleep(Duration::from_millis(40)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(e);
                }
            }
        };
        let mut stderr = reader
            .join()
            .map_err(|_| "FFmpeg log reader stopped unexpectedly.".to_string())?;
        if preflight && started.elapsed() > Duration::from_secs(30) {
            stderr.push_str("\nGPU check timed out.\n");
        }
        Ok::<_, String>(ProcessOutput {
            success: exit.map_err(|e| e.to_string())?.success(),
            stderr,
            command: display_command(&program, args),
        })
    });
    result
}

pub fn run(request: EncodeRequest, runtime: &Runtime) -> Result<EncodeResult, String> {
    let transition = runtime.transition.lock().unwrap();
    if runtime
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("An encode is already running in this window.".into());
    }
    runtime.canceled.store(false, Ordering::SeqCst);
    runtime.committed.store(false, Ordering::SeqCst);
    *runtime.status.lock().unwrap() = EncodeStatus {
        running: true,
        message: "Inspecting input...".into(),
        ..Default::default()
    };
    drop(transition);
    let result = run_inner(&request, runtime);
    let _transition = runtime.transition.lock().unwrap();
    let canceled = runtime.is_canceled();
    {
        let mut status = runtime.status.lock().unwrap();
        status.running = false;
        status.eta_seconds = None;
        status.message = if canceled {
            "Canceled. Partial output removed.".into()
        } else if result.as_ref().is_ok_and(|r| r.success) {
            status.progress = 100.0;
            "Completed".into()
        } else {
            "Failed".into()
        };
    }
    runtime.running.store(false, Ordering::SeqCst);
    if canceled {
        result.or_else(|error| {
            Ok(EncodeResult {
                command_line: String::new(),
                stdout: String::new(),
                stderr: error,
                success: false,
                canceled: true,
                output_path: request.output_path,
                output_size_bytes: None,
                pipeline: "Preparation canceled".into(),
            })
        })
    } else {
        result
    }
}

fn run_inner(request: &EncodeRequest, runtime: &Runtime) -> Result<EncodeResult, String> {
    let summary = media::probe(&request.input_path)?;
    validate(request, &summary)?;
    let duration = clip_duration(request, &summary)?;
    let output = Path::new(&request.output_path);
    if output
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
        != Some("mkv")
    {
        return Err("Output must use the .mkv extension.".into());
    }
    if output.exists() {
        return Err(
            "Output already exists. Choose a new filename; existing files are never overwritten."
                .into(),
        );
    }
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = parent
        .canonicalize()
        .map_err(|e| format!("Output folder is unavailable: {e}"))?;
    let final_path = parent.join(output.file_name().ok_or("Choose an output filename.")?);
    // TempPath owns only this job's artifact and removes it on every failure/cancel path.
    let temporary = tempfile::Builder::new()
        .prefix(".encoder-helper-")
        .suffix(".partial.mkv")
        .tempfile_in(&parent)
        .map_err(|e| format!("Cannot write to output folder: {e}"))?
        .into_temp_path();
    runtime.check_cancel()?;
    let mut diagnostics = String::new();
    let mut gpu = request.acceleration == "auto" && media::has_filter("scale_cuda");
    if gpu {
        runtime.message("Checking GPU decode, filters, and NVENC...");
        match build_args(request, &summary, true, &temporary, true) {
            Ok(args) => {
                let test = execute(&args, duration, runtime, true)?;
                diagnostics = format!("GPU preflight:\n{}\n{}\n", test.command, test.stderr);
                gpu = test.success;
            }
            Err(e) => {
                diagnostics = format!("GPU path unavailable: {e}\n");
                gpu = false;
            }
        }
    }
    runtime.check_cancel()?;
    let pipeline = if gpu {
        "NVDEC + CUDA filters + HEVC NVENC"
    } else {
        "CPU decode / parallel filters + HEVC NVENC"
    };
    runtime.message(pipeline);
    let args = build_args(request, &summary, gpu, &temporary, false)?;
    let encoded = execute(&args, duration, runtime, false)?;
    let _transition = runtime.transition.lock().unwrap();
    let canceled = runtime.is_canceled();
    let mut output_size = None;
    let success = encoded.success && !canceled;
    if success {
        runtime.message("Saving completed video...");
        output_size = std::fs::metadata(&temporary).ok().map(|m| m.len());
        temporary.persist_noclobber(&final_path).map_err(|e| {
            format!("Could not save completed video (destination may already exist): {e}")
        })?;
        // Once published, a late cancel must not claim it removed the completed file.
        runtime.committed.store(true, Ordering::SeqCst);
    }
    Ok(EncodeResult {
        command_line: encoded.command,
        stdout: String::new(),
        stderr: format!(
            "{diagnostics}{}{}",
            encoded.stderr,
            if canceled {
                "\nCanceled by user. Partial output removed.\n"
            } else {
                ""
            }
        ),
        success,
        canceled,
        output_path: final_path.to_string_lossy().into_owned(),
        output_size_bytes: output_size,
        pipeline: pipeline.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> EncodeRequest {
        EncodeRequest {
            input_path: "source.mkv".into(),
            output_path: "output.mkv".into(),
            selected_video_index: 0,
            selected_audio_indexes: vec![1],
            selected_subtitle_indexes: vec![],
            include_subtitles: false,
            include_english_only_subtitles: true,
            cq: 17,
            preset: "p4".into(),
            quality_mode: "target_size".into(),
            target_percent: 70.0,
            resolution_percent: 50.0,
            start_seconds: 10.0,
            end_seconds: Some(30.0),
            cpu_mode: "balanced".into(),
            acceleration: "cpu".into(),
            crop: None,
        }
    }

    fn summary() -> ProbeSummary {
        media::parse_summary("source.mkv", &json!({"streams":[{"index":0,"codec_type":"video","width":1920,"height":1080},
            {"index":1,"codec_type":"audio","bit_rate":"640000"}],"format":{"duration":"100","size":"100000000"}})).unwrap()
    }

    #[test]
    fn target_size_reserves_audio_and_mux_overhead() {
        let bps = target_bitrate(100_000_000, 100.0, 70.0, 640_000).unwrap();
        let estimated = (bps + 640_000) as f64 / 8.0 * 20.0 * 1.015;
        assert!((estimated - 14_000_000.0).abs() < 100.0);
        assert!(target_bitrate(100, 100.0, 10.0, 640_000).is_err());
    }

    #[test]
    fn trims_seek_before_decode_and_use_selected_duration() {
        let args = build_args(
            &request(),
            &summary(),
            false,
            Path::new("temporary.mkv"),
            false,
        )
        .unwrap();
        let index = |flag| args.iter().position(|v| v == flag).unwrap();
        assert!(index("-ss") < index("-i"));
        assert_eq!(args[index("-t") + 1], "20.000000");
        assert!(args.iter().any(|s| s.contains("scale=960:540")));
        assert!(!args.iter().any(|s| s == "-color_trc"));
    }

    #[test]
    fn rejects_invalid_trim_and_track_selection() {
        let mut r = request();
        r.end_seconds = Some(5.0);
        assert!(clip_duration(&r, &summary()).is_err());
        r.selected_audio_indexes = vec![99];
        assert!(validate(&r, &summary()).is_err());
    }

    #[test]
    fn crop_changes_dimensions_and_rejects_out_of_bounds_or_odd_pixels() {
        let mut r = request();
        r.crop = Some(CropRect {
            x: 100,
            y: 50,
            width: 800,
            height: 400,
        });
        assert!(validate(&r, &summary()).is_ok());
        let args = build_args(&r, &summary(), false, Path::new("temporary.mkv"), false).unwrap();
        assert!(args
            .iter()
            .any(|s| s.contains("crop=800:400:100:50,scale=400:200")));
        r.crop.as_mut().unwrap().width = 9000;
        assert!(validate(&r, &summary()).is_err());
        r.crop.as_mut().unwrap().width = 801;
        assert!(validate(&r, &summary()).is_err());
    }

    #[test]
    #[ignore = "requires ENCODER_HELPER_TEST_MEDIA and an NVIDIA GPU"]
    fn cropped_cpu_and_gpu_encodes_have_matching_dimensions() {
        let source = std::env::var("ENCODER_HELPER_TEST_MEDIA").unwrap();
        let folder = tempfile::tempdir().unwrap();
        for acceleration in ["cpu", "auto"] {
            let mut r = request();
            r.input_path = source.clone();
            r.output_path = folder
                .path()
                .join(format!("cropped-{acceleration}.mkv"))
                .to_string_lossy()
                .into_owned();
            r.crop = Some(CropRect {
                x: 100,
                y: 50,
                width: 800,
                height: 400,
            });
            r.start_seconds = 1.0;
            r.end_seconds = Some(3.0);
            r.acceleration = acceleration.into();
            let output = run(r.clone(), &Runtime::default()).unwrap();
            assert!(output.success, "{}", output.stderr);
            let actual = media::probe(&r.output_path).unwrap();
            assert_eq!(actual.video_streams[0].width, Some(400));
            assert_eq!(actual.video_streams[0].height, Some(200));
            if acceleration == "auto" {
                assert!(output.pipeline.starts_with("NVDEC"), "{}", output.stderr);
            }
        }
    }

    #[test]
    fn temporary_output_does_not_overwrite_existing_destination() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("original.mkv");
        std::fs::write(&destination, b"original").unwrap();
        let temporary = tempfile::NamedTempFile::new_in(directory.path())
            .unwrap()
            .into_temp_path();
        assert!(temporary.persist_noclobber(&destination).is_err());
        assert_eq!(std::fs::read(destination).unwrap(), b"original");
    }

    #[test]
    #[ignore = "requires ENCODER_HELPER_TEST_MEDIA and an NVIDIA GPU"]
    fn ffmpeg_trim_resize_preview_and_gpu_roundtrip() {
        let source =
            std::env::var("ENCODER_HELPER_TEST_MEDIA").expect("Set ENCODER_HELPER_TEST_MEDIA");
        let folder = tempfile::tempdir().unwrap();
        for acceleration in ["cpu", "auto"] {
            let mut r = request();
            r.input_path = source.clone();
            r.output_path = folder
                .path()
                .join(format!("output-{acceleration}.mkv"))
                .to_string_lossy()
                .into_owned();
            r.start_seconds = 1.0;
            r.end_seconds = Some(4.0);
            r.acceleration = acceleration.into();
            let runtime = Runtime::default();
            let encoded = run(r.clone(), &runtime).unwrap();
            assert!(encoded.success, "{}", encoded.stderr);
            let actual = media::probe(&r.output_path).unwrap();
            assert_eq!(actual.video_streams[0].codec_name, "hevc");
            assert_eq!(actual.video_streams[0].width, Some(640));
            assert_eq!(actual.video_streams[0].height, Some(360));
            assert!(
                (actual.duration_seconds.unwrap() - 3.0).abs() < 0.15,
                "duration={:?}\n{}\n{}",
                actual.duration_seconds,
                encoded.command_line,
                encoded.stderr
            );
            assert_eq!(actual.audio_streams[0].codec_name, "aac");
            assert_eq!(actual.audio_streams[0].language.as_deref(), Some("eng"));
            assert!(!actual.has_hdr10);
            assert_eq!(runtime.status().progress, 100.0);
            assert!(!runtime.status().running);
            if acceleration == "auto" {
                assert!(encoded.pipeline.starts_with("NVDEC"), "{}", encoded.stderr);
            }
            let preview = media::PreviewCache::default()
                .frame_sized(&r.output_path, 0, 1.0, 640)
                .unwrap();
            assert!(preview.starts_with("data:image/jpeg;base64,/9j/"));
            assert!(run(r, &Runtime::default()).is_err());
        }
    }

    #[test]
    #[ignore = "requires ENCODER_HELPER_TEST_MEDIA"]
    fn cancel_during_preparation_removes_only_temporary_output() {
        let source =
            std::env::var("ENCODER_HELPER_TEST_MEDIA").expect("Set ENCODER_HELPER_TEST_MEDIA");
        let folder = tempfile::tempdir().unwrap();
        let mut r = request();
        r.input_path = source;
        r.output_path = folder
            .path()
            .join("cancelled.mkv")
            .to_string_lossy()
            .into_owned();
        r.start_seconds = 0.0;
        r.end_seconds = Some(6.0);
        let keep = folder.path().join("existing.mkv");
        std::fs::write(&keep, b"keep").unwrap();
        let runtime = Runtime::default();
        std::thread::scope(|scope| {
            let job = scope.spawn(|| run(r, &runtime));
            while !runtime.running.load(Ordering::SeqCst) {
                std::thread::yield_now();
            }
            assert!(runtime.cancel());
            let result = job.join().unwrap();
            assert!(result.is_err() || result.is_ok_and(|r| r.canceled));
        });
        assert!(!runtime.status().running);
        assert_eq!(std::fs::read(&keep).unwrap(), b"keep");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
    }
}
