// SPDX-License-Identifier: BSD-3-Clause
use std::time::Duration;
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Option<Vec<u8>>)>>);

#[derive(serde::Serialize)]
pub struct Release {
    enabled: bool,
    version: Option<String>,
}

fn main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window can manage updates".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn check_update(
    window: WebviewWindow,
    state: State<'_, Pending>,
) -> Result<Release, String> {
    main_window(&window)?;
    let mut pending = state.0.try_lock().map_err(|e| e.to_string())?;
    let enabled = window
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["pubkey"].as_str())
        .is_some_and(|key| !key.trim().is_empty());
    if enabled && pending.is_none() {
        let updater = window
            .updater_builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        if let Some(mut update) = updater.check().await.map_err(|e| e.to_string())? {
            update.timeout = Some(Duration::from_secs(600));
            *pending = Some((update, None));
        }
    }
    Ok(Release {
        enabled,
        version: pending.as_ref().map(|(update, _)| update.version.clone()),
    })
}

#[tauri::command]
pub async fn download_update(
    window: WebviewWindow,
    state: State<'_, Pending>,
) -> Result<(), String> {
    main_window(&window)?;
    let mut pending = state.0.try_lock().map_err(|e| e.to_string())?;
    let (update, bytes) = pending.as_mut().ok_or("No available update")?;
    if bytes.is_none() {
        // The plugin verifies the signature before returning any bytes.
        *bytes = Some(
            update
                .download(|_, _| {}, || {})
                .await
                .map_err(|e| e.to_string())?,
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    window: WebviewWindow,
    state: State<'_, Pending>,
) -> Result<(), String> {
    main_window(&window)?;
    let pending = state.0.try_lock().map_err(|e| e.to_string())?;
    let (update, bytes) = pending.as_ref().ok_or("No available update")?;
    update
        .install(bytes.as_ref().ok_or("Download the update first")?)
        .map_err(|e| e.to_string())?;
    window.app_handle().restart()
}
