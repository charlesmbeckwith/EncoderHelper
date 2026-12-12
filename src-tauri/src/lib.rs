mod encoder;
mod media;
mod preview;
mod shell;

use encoder::{EncodeRequest, EncodeResult, EncodeStatus, Runtime};
use media::{PreviewCache, ProbeSummary};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

#[derive(Default)]
struct AppState {
    runtime: Arc<Runtime>,
    previews: Arc<PreviewCache>,
    processed_previews: Arc<preview::PreviewService>,
    preview_state: Mutex<serde_json::Value>,
}

#[tauri::command]
async fn probe_media(input_path: String) -> Result<ProbeSummary, String> {
    tauri::async_runtime::spawn_blocking(move || media::probe(&input_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn preview_frame(
    input_path: String,
    video_index: u32,
    seconds: f64,
    max_width: Option<u32>,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let previews = Arc::clone(&state.previews);
    tauri::async_runtime::spawn_blocking(move || {
        previews.frame_sized(&input_path, video_index, seconds, max_width.unwrap_or(640))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_encode_status(state: tauri::State<'_, AppState>) -> EncodeStatus {
    state.runtime.status()
}

#[tauri::command]
fn cancel_encode(state: tauri::State<'_, AppState>) -> bool {
    state.runtime.cancel()
}

#[tauri::command]
async fn run_encode(
    request: EncodeRequest,
    state: tauri::State<'_, AppState>,
) -> Result<EncodeResult, String> {
    let runtime = Arc::clone(&state.runtime);
    let previews = Arc::clone(&state.processed_previews);
    previews.cancel();
    // Process I/O stays off both the webview and async executor threads.
    tauri::async_runtime::spawn_blocking(move || {
        while previews.running() {
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        encoder::run(request, &runtime)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn render_preview(
    request: preview::PreviewRequest,
    state: tauri::State<'_, AppState>,
) -> Result<preview::PreviewResult, String> {
    if state.runtime.status().running {
        return Err("Preview rendering is paused during encoding.".into());
    }
    let service = Arc::clone(&state.processed_previews);
    let ticket = service.begin();
    tauri::async_runtime::spawn_blocking(move || service.render(request, ticket))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn cancel_preview(state: tauri::State<'_, AppState>) {
    state.processed_previews.cancel();
}

#[tauri::command]
fn publish_preview_state(
    payload: serde_json::Value,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut current = state.preview_state.lock().unwrap();
    if !current.is_object() {
        *current = serde_json::json!({});
    }
    let changes = payload.as_object().ok_or("Invalid preview update.")?;
    for (key, value) in changes {
        current[key] = value.clone();
    }
    drop(current);
    app.emit_to("preview", "preview-state", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_preview_state(state: tauri::State<'_, AppState>) -> serde_json::Value {
    state.preview_state.lock().unwrap().clone()
}

#[tauri::command]
fn preview_action(action: serde_json::Value, app: tauri::AppHandle) -> Result<(), String> {
    app.emit_to("main", "preview-action", action)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn preview_window(open: bool, app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("preview") {
        if open {
            window.show().map_err(|e| e.to_string())?;
            window.set_focus().map_err(|e| e.to_string())?;
        } else {
            window.close().map_err(|e| e.to_string())?;
        }
    } else if open {
        tauri::WebviewWindowBuilder::new(
            &app,
            "preview",
            tauri::WebviewUrl::App("index.html?preview=1".into()),
        )
        .title("Encoder Helper - Preview")
        .inner_size(960.0, 720.0)
        .min_inner_size(400.0, 340.0)
        .decorations(false)
        .build()
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn window_control(action: String, window: tauri::WebviewWindow) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize(),
        "maximize" => {
            if window.is_maximized().map_err(|e| e.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "close" => window.close(),
        _ => return Err("Unknown window action.".into()),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn preview_on_top(enabled: bool, app: tauri::AppHandle) -> Result<(), String> {
    app.get_webview_window("preview")
        .ok_or("Preview window is closed.")?
        .set_always_on_top(enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_launch_file() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .map(std::path::PathBuf::from)
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn context_menu(action: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || shell::configure(&action))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            probe_media,
            preview_frame,
            run_encode,
            get_encode_status,
            cancel_encode,
            get_launch_file,
            context_menu,
            render_preview,
            cancel_preview,
            publish_preview_state,
            get_preview_state,
            preview_action,
            preview_window,
            preview_on_top,
            window_control
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "preview" {
                    let _ = window.app_handle().emit_to("main", "preview-closed", ());
                }
                if window.label() == "main" {
                    window.state::<AppState>().processed_previews.cancel();
                    if let Some(preview) = window.app_handle().get_webview_window("preview") {
                        let _ = preview.close();
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Unable to start Encoder Helper");
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            let runtime = Arc::clone(&app.state::<AppState>().runtime);
            let previews = Arc::clone(&app.state::<AppState>().processed_previews);
            if runtime.status().running || previews.running() {
                api.prevent_exit();
                runtime.cancel();
                previews.cancel();
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    while runtime.status().running || previews.running() {
                        std::thread::sleep(std::time::Duration::from_millis(40));
                    }
                    app.exit(0);
                });
            }
        }
    });
}
