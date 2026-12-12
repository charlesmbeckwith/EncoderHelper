use crate::{
    encoder::{self, EncodeRequest, Runtime},
    media,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::Read,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

#[derive(Clone, Deserialize)]
pub struct PreviewRequest {
    pub encode: EncodeRequest,
    pub seconds: f64,
    pub looping: bool,
}

#[derive(Clone, Serialize)]
pub struct PreviewResult {
    pub image: String,
    pub video: Option<String>,
    pub seconds: f64,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub pipeline: String,
}

#[derive(Default)]
pub struct PreviewService {
    active: Mutex<Option<Arc<AtomicBool>>>,
    gate: Mutex<()>,
    cache: Mutex<VecDeque<(String, PreviewResult)>>,
    pending: Arc<AtomicUsize>,
}

pub struct Ticket {
    cancel: Arc<AtomicBool>,
    pending: Arc<AtomicUsize>,
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.pending.fetch_sub(1, Ordering::SeqCst);
    }
}

impl PreviewService {
    pub fn begin(&self) -> Ticket {
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(old) = self.active.lock().unwrap().replace(Arc::clone(&cancel)) {
            old.store(true, Ordering::SeqCst);
        }
        self.pending.fetch_add(1, Ordering::SeqCst);
        Ticket {
            cancel,
            pending: Arc::clone(&self.pending),
        }
    }
    pub fn cancel(&self) {
        if let Some(active) = self.active.lock().unwrap().as_ref() {
            active.store(true, Ordering::SeqCst);
        }
    }
    pub fn running(&self) -> bool {
        self.pending.load(Ordering::SeqCst) > 0
    }

    pub fn render(
        &self,
        mut request: PreviewRequest,
        ticket: Ticket,
    ) -> Result<PreviewResult, String> {
        let _gate = self.gate.lock().unwrap();
        check_cancel(&ticket.cancel)?;
        let metadata = std::fs::metadata(&request.encode.input_path).map_err(|e| e.to_string())?;
        request.encode.output_path.clear();
        let key = format!(
            "{}|{:?}|{}|{}|{}",
            serde_json::to_string(&request.encode).map_err(|e| e.to_string())?,
            metadata.modified(),
            metadata.len(),
            request.seconds,
            request.looping
        );
        if let Some((_, result)) = self.cache.lock().unwrap().iter().find(|(k, _)| *k == key) {
            return Ok(result.clone());
        }
        let summary = media::probe(&request.encode.input_path)?;
        let source_duration = summary
            .duration_seconds
            .ok_or("Preview needs a video with a known duration.")?;
        let source = summary
            .video_streams
            .iter()
            .find(|s| s.index == request.encode.selected_video_index)
            .ok_or("Video track missing.")?;
        let frame = 1.0 / source.fps.unwrap_or(25.0);
        let end = request
            .encode
            .end_seconds
            .unwrap_or(source_duration)
            .min(source_duration);
        if !request.seconds.is_finite()
            || request.seconds < request.encode.start_seconds
            || request.seconds > end - frame + 0.000001
        {
            return Err("Choose a preview time inside the trimmed video.".into());
        }
        let duration = (if request.looping { 3.0_f64 } else { 0.5_f64 }).min(end - request.seconds);
        let folder = tempfile::tempdir().map_err(|e| e.to_string())?;
        let encoded_path = folder.path().join("encoded-sample.mkv");
        let mut encode = request.encode.clone();
        encode.output_path = encoded_path.to_string_lossy().into_owned();
        encode.start_seconds = request.seconds;
        encode.end_seconds = Some(request.seconds + duration);
        // Audio selection remains intact so the bitrate budget matches the final file.
        encode.include_subtitles = false;
        let result = encoder::run(encode, &Runtime::with_cancel(Arc::clone(&ticket.cancel)))?;
        check_cancel(&ticket.cancel)?;
        if !result.success {
            return Err(format!("Preview encode failed:\n{}", result.stderr));
        }
        let encoded = media::probe(&encoded_path.to_string_lossy())?;
        let video = &encoded.video_streams[0];
        let display_filter = display_filter(video)?;
        let poster = folder.path().join("poster.jpg");
        run_process(
            &[
                "-hide_banner".into(),
                "-loglevel".into(),
                "error".into(),
                "-nostdin".into(),
                "-y".into(),
                "-threads".into(),
                "2".into(),
                "-filter_threads".into(),
                "2".into(),
                "-i".into(),
                encoded_path.to_string_lossy().into_owned(),
                "-an".into(),
                "-sn".into(),
                "-vf".into(),
                display_filter.clone(),
                "-frames:v".into(),
                "1".into(),
                "-c:v".into(),
                "mjpeg".into(),
                "-q:v".into(),
                "2".into(),
                "-threads".into(),
                "1".into(),
                poster.to_string_lossy().into_owned(),
            ],
            &ticket.cancel,
        )?;
        let image = format!(
            "data:image/jpeg;base64,{}",
            STANDARD.encode(std::fs::read(poster).map_err(|e| e.to_string())?)
        );
        let mut clip = None;
        if request.looping {
            let proxy = folder.path().join("display-preview.mp4");
            run_process(
                &[
                    "-hide_banner".into(),
                    "-loglevel".into(),
                    "error".into(),
                    "-nostdin".into(),
                    "-y".into(),
                    "-threads".into(),
                    "2".into(),
                    "-filter_threads".into(),
                    "2".into(),
                    "-i".into(),
                    encoded_path.to_string_lossy().into_owned(),
                    "-an".into(),
                    "-sn".into(),
                    "-vf".into(),
                    display_filter,
                    "-c:v".into(),
                    "h264_nvenc".into(),
                    "-preset".into(),
                    "p4".into(),
                    "-rc".into(),
                    "vbr".into(),
                    "-cq".into(),
                    "14".into(),
                    "-b:v".into(),
                    "0".into(),
                    "-pix_fmt".into(),
                    "yuv420p".into(),
                    "-map_metadata".into(),
                    "-1".into(),
                    "-movflags".into(),
                    "+faststart".into(),
                    proxy.to_string_lossy().into_owned(),
                ],
                &ticket.cancel,
            )?;
            clip = Some(format!(
                "data:video/mp4;base64,{}",
                STANDARD.encode(std::fs::read(proxy).map_err(|e| e.to_string())?)
            ));
        }
        check_cancel(&ticket.cancel)?;
        let preview = PreviewResult {
            image,
            video: clip,
            seconds: request.seconds,
            duration,
            width: video.width.unwrap_or(2),
            height: video.height.unwrap_or(2),
            pipeline: result.pipeline,
        };
        let mut cache = self.cache.lock().unwrap();
        if cache.len() >= 6 {
            cache.pop_front();
        }
        cache.push_back((key, preview.clone()));
        Ok(preview)
    }
}

fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::SeqCst) {
        Err("Preview superseded.".into())
    } else {
        Ok(())
    }
}

fn display_filter(video: &media::VideoStreamInfo) -> Result<String, String> {
    let mut filter = "scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2".to_string();
    if video.has_hdr10 || video.color_transfer.as_deref() == Some("arib-std-b67") {
        if media::has_filter("tonemapx") {
            filter.push_str(
                ",tonemapx=tonemap=bt2390:desat=0:t=bt709:m=bt709:p=bt709:format=yuv420p",
            );
        } else if media::has_filter("zscale") {
            filter.push_str(",zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable,zscale=p=bt709:t=bt709:m=bt709:r=tv");
        } else {
            return Err("An HDR display preview needs a tone-mapping filter.".into());
        }
    }
    filter.push_str(",format=yuv420p,setsar=1");
    Ok(filter)
}

fn run_process(args: &[String], cancel: &AtomicBool) -> Result<(), String> {
    check_cancel(cancel)?;
    let mut child = media::command(media::ffmpeg_bin())
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut pipe = child
        .stderr
        .take()
        .ok_or("Cannot capture preview output.")?;
    let result = std::thread::scope(|scope| {
        let reader = scope.spawn(move || {
            let mut text = String::new();
            let _ = pipe.read_to_string(&mut text);
            text
        });
        let started = Instant::now();
        let exit = loop {
            if cancel.load(Ordering::SeqCst) || started.elapsed() > Duration::from_secs(60) {
                let _ = child.kill();
                break child.wait();
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => std::thread::sleep(Duration::from_millis(30)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(e);
                }
            }
        };
        let log = reader.join().map_err(|_| "Preview log reader failed.")?;
        check_cancel(cancel)?;
        if started.elapsed() > Duration::from_secs(60) {
            return Err("Preview display conversion timed out.".into());
        }
        if !exit.map_err(|e| e.to_string())?.success() {
            return Err(format!("Preview display conversion failed:\n{log}"));
        }
        Ok(())
    });
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_ticket_cancels_old_preview() {
        let service = PreviewService::default();
        let first = service.begin();
        let second = service.begin();
        assert!(check_cancel(&first.cancel).is_err());
        assert!(check_cancel(&second.cancel).is_ok());
        service.cancel();
        assert!(check_cancel(&second.cancel).is_err());
    }

    #[test]
    #[ignore = "requires ENCODER_HELPER_TEST_MEDIA and an NVIDIA GPU"]
    fn encoded_frame_and_three_second_loop_match_crop_and_settings() {
        let source = std::env::var("ENCODER_HELPER_TEST_MEDIA").unwrap();
        let request: PreviewRequest = serde_json::from_value(serde_json::json!({
            "encode": { "input_path": source, "output_path": "unused.mkv", "selected_video_index": 0,
                "selected_audio_indexes": [1], "selected_subtitle_indexes": [], "include_subtitles": false,
                "include_english_only_subtitles": true, "cq": 17, "preset": "p4", "quality_mode": "cq",
                "target_percent": 70.0, "resolution_percent": 50.0, "start_seconds": 0.0, "end_seconds": 6.0,
                "cpu_mode": "balanced", "acceleration": "auto", "crop": { "x": 100, "y": 50, "width": 800, "height": 400 } },
            "seconds": 1.0, "looping": true
        })).unwrap();
        let service = PreviewService::default();
        let preview = service.render(request.clone(), service.begin()).unwrap();
        assert!(preview.image.starts_with("data:image/jpeg;base64,/9j/"));
        assert_eq!((preview.width, preview.height), (400, 200));
        assert!((preview.duration - 3.0).abs() < 0.001);
        let bytes = STANDARD
            .decode(
                preview
                    .video
                    .unwrap()
                    .strip_prefix("data:video/mp4;base64,")
                    .unwrap(),
            )
            .unwrap();
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("loop.mp4");
        std::fs::write(&path, bytes).unwrap();
        let actual = media::probe(&path.to_string_lossy()).unwrap();
        assert_eq!(actual.video_streams[0].codec_name, "h264");
        assert!((actual.duration_seconds.unwrap() - 3.0).abs() < 0.15);
        let mut still = request;
        still.looping = false;
        let preview = service.render(still, service.begin()).unwrap();
        assert!(preview.video.is_none());
    }
}
