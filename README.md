# Encoder Helper

Tauri + React desktop tool for quick HEVC / MKV conversions. Select a file in the app or right-click a video in Windows Explorer and choose **Reencode Video**.

The video encoder requires an NVIDIA GPU with HEVC NVENC and an FFmpeg build that supports it. CPU mode moves decoding and filtering to the CPU, not encoding.

## Quick conversion

- **Target size**: choose 5-100% of the original bitrate budget for the footage you keep. The estimate includes copied audio, trim duration, and a 1.5% container allowance. NVENC uses VBR with quarter-resolution multipass analysis; this is an approximate target, not a guaranteed byte count.
- **Resolution**: keep the original dimensions or scale down to 25-100%, retaining the aspect ratio with even dimensions. At a fixed size target, reducing resolution gives each remaining pixel more bitrate.
- **Quality (CQ)**: optional alternative to the size target. CQ 17 is the default; lower values request higher quality. File size cannot be predicted from CQ, and re-encoding can increase it.
- **Presets**: High detail (CQ 14), Everyday (CQ 20), Half the size (50% size target), and Screen recording (CQ 20 / 75% resolution). Choose Custom to use Make it fit, or Customize preset to continue from the selected preset's settings. Presets keep the current crop, trim and track selections.
- **Preview & compare**: a right-side panel renders a short HEVC sample with the selected settings. Choose the timestamp and toggle Loop 3 seconds. Setting changes debounce for 550 ms and cancel superseded work. Still mode encodes up to half a second; loop mode uses up to three seconds, limited by the trim end. The displayed image / H.264 loop is a browser-compatible SDR proxy of that HEVC sample, at up to 1280x720. Full output resolution and short-sample rate control can differ from the display proxy.
- **Comparison**: Compare / pin preview keeps the current sample and settings as an immutable reference. Juxtapose shows both samples side by side; Superimpose reveals the current sample over the reference with a draggable wipe. Video comparisons synchronize playback. Replace reference captures the latest sample; Clear comparison returns to a single preview.
- **Floating preview**: Pop out video opens a separate resizable window that follows the main app's preview, comparison, timestamp and playback controls. Keep on top is optional; Dock video or the pop-out's close button returns to the main app. Media updates are sent only when the sample changes, keeping wipe movements lightweight.
- **Crop**: Crop video opens the uncropped source frame with a draggable selection, eight resize handles, a rule-of-thirds grid, aspect ratios, reset and exact pixel inputs. Auto zoom settles around the selection when you release a handle and pulls back as you expand it, leaving context around the edges. Show full frame disables zoom without changing the crop. Source previews use up to 2560 pixels of detail without upscaling. Crop is applied before resolution scaling in previews and final encoding. Coordinates and dimensions use even source pixels for 4:2:0 video.
- **Trim**: expand the trim editor and drag either yellow handle. While holding it, move the pointer upward to slow horizontal scrubbing progressively (50%, 25%, 10%, 5%, 2% speed). Vertical movement alone does not change the cut; dragging snaps to source frames. Arrow keys move one frame, Shift+Arrow one second. Endpoints and a thumbnail filmstrip show the source. Variable frame rate uses the source's average frame rate as a preview approximation.
- **Tracks**: defaults to one preferred English surround track (or the first available track). Audio is copied, preserving its channels and existing Atmos data. English subtitles are selectable and excluded by default. Silent output is supported.
- **Output**: always a new `.mkv`. Existing files are never overwritten. Cancel waits for FFmpeg to exit and removes only the current temporary output. Closing the app during a job requests the same cleanup.
- **Progress**: the spectrum bar beside the size estimate shows the share of the original file you expect to save. During encoding, a separate full-width bar follows FFmpeg's reported progress, with speed, remaining time and Cancel always visible. The result compares actual file sizes, including when an encode grew. Loading wheels indicate work without a known duration; the small ring beside playback time follows the loop.

Re-encoding is lossy. Neither CQ nor a file-size target guarantees unchanged quality. The UI labels savings as estimates and reports the actual size afterward.

## Hardware and color handling

Automatic mode tests two frames through NVIDIA decoding, CUDA scaling/filtering, and HEVC NVENC before starting a full job. If the test fails, it uses CPU decoding and slice-threaded filters feeding NVENC. The selected pipeline and preflight diagnostics are included in Copy Result.

Dolby Vision without an HDR10-compatible base uses Jellyfin FFmpeg's `tonemap_cuda` on the GPU or the known-working `tonemapx` CPU path, applying Dolby Vision metadata to produce SDR Rec.709. It does not fall back to retagging DV pixels as SDR. HDR10 inputs keep a 10-bit encode and their source color signaling. Preview images are tone-mapped to SDR for display.

The app prefers Jellyfin's FFmpeg installation at `C:\Program Files\Jellyfin\Server\ffmpeg.exe` on Windows or `/usr/lib/jellyfin-ffmpeg/ffmpeg` on Linux. Otherwise it uses `PATH`. Override with `ENCODER_HELPER_FFMPEG` and `ENCODER_HELPER_FFPROBE`.

Decoding, filtering, encoding, and muxing stream through FFmpeg concurrently. CPU filtering uses half the logical processors by default (**Balanced**), with **Background** (quarter) and **Performance** (all) available. Thread counts are not exact CPU percentage limits. Previews use at most two decoders, each with a small thread pool, plus an in-memory frame cache. Full-file jobs are not split into separate encodes, avoiding concatenation and audio synchronization issues.

Processed previews run one job at a time, cache six recent samples in memory, cancel older requests, and stop before a full encode starts. The installed Jellyfin build lacks a CUDA crop filter, so GPU cropping briefly downloads a frame, crops it, then uploads the cropped frame before GPU scaling / encoding. Temporary preview files are removed after rendering. Both windows use the same dark custom title bar, with native dragging, double-click maximization, minimize and close controls.

## Development

Requires Node.js 20+, Rust stable, FFmpeg/FFprobe, and the platform's Tauri prerequisites (on Windows: MSVC build tools and WebView2).

```powershell
npm install
npm run tauri dev
```

## Windows right-click setup

Build a standalone executable so the shortcut works without a dev server:

```powershell
npm run desktop
```

Open `src-tauri\target\release\encoder-helper.exe`, expand **Windows right-click shortcut**, and choose **Add right-click shortcut**. This registers both the Explorer command and an **Open With > Reencode Video** application for common video extensions, for your Windows account only. It does not change your default player. Windows 11 may place the command in **Show more options**. You can remove it from the same panel.

You can also use PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\WindowsContextMenu.ps1 -Action install -Executable "$PWD\src-tauri\target\release\encoder-helper.exe"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\WindowsContextMenu.ps1 -Action remove
```

Keep the executable at the registered location, or register it again after moving it. A file path supplied as a command-line argument opens directly in the quick conversion window:

```powershell
& .\src-tauri\target\release\encoder-helper.exe --quick 'D:\Videos\my clip.mp4'
```

## Verification

```powershell
npm run build
npm run test:ui
cd src-tauri
cargo test --lib
```

The opt-in FFmpeg integration tests use a six-second 1280x720 clip with an English AAC audio track and require NVIDIA hardware:

```powershell
$env:ENCODER_HELPER_TEST_MEDIA = 'K:\path\to\six-second-test.mp4'
cargo test --lib -- --include-ignored --test-threads=1
```

They check actual CPU/GPU pipeline execution, HEVC output, crop bounds and dimensions, resizing, trimmed duration with copied audio, processed JPEG / three-second H.264 previews, superseded-job cancellation, cleanup, and protection of existing files.

The Playwright UI tests use Microsoft Edge and a mocked Tauri bridge to exercise size calculations, pointer/keyboard trimming, upward-drag precision, preview refresh, immutable reference comparisons, wipe layout, loop playback, presets, crop controls, pop-out commands, custom window controls, English subtitle selection, and narrow-window layout. Actual media processing is covered separately by the Rust integration tests above.
