// SPDX-License-Identifier: BSD-3-Clause
mod cortex_bridge;
mod cortex_core;
mod cortex_engine;
mod cortex_security;
mod debug_engine;
mod debug_eval;
mod debug_image;
mod gdb_server;
mod mcp;
mod probex_usb;
mod rv32;
mod serial;
mod step_ipc;
mod trace;
mod usb_bulk;
mod workspace_files;

use gdb_server::{
    probex_gdb_server_start, probex_gdb_server_status, probex_gdb_server_stop,
    probex_gdb_update_threads, GdbServerState,
};
use probex_usb::{
    probex_v2_close, probex_v2_list_devices, probex_v2_open, probex_v2_send, ProbeXUsbState,
};
use serial::{
    probex_serial_close, probex_serial_list, probex_serial_open, probex_serial_write, SerialState,
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn probex_open_panel_window(
    app: tauri::AppHandle,
    label: String,
    title: String,
    url_path: String,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let safe_label = if label.starts_with("popout-") {
        label
    } else {
        format!("popout-{label}")
    };

    if let Some(existing) = app.get_webview_window(&safe_label) {
        existing.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    WebviewWindowBuilder::new(&app, &safe_label, WebviewUrl::App(url_path.into()))
        .title(format!("ProbeX Insight — {title}"))
        .inner_size(width.unwrap_or(920.0), height.unwrap_or(620.0))
        .min_inner_size(520.0, 360.0)
        .resizable(true)
        .build()
        .map_err(|e| format!("创建独立面板窗口失败: {e}"))?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(step_ipc::StepIpc::default())
        .manage(workspace_files::Files::default())
        .manage(trace::TraceFile::default())
        .manage(ProbeXUsbState::default())
        .manage(GdbServerState::default())
        .manage(mcp::Bridge::default())
        .on_page_load(|webview, _| {
            if webview.label() == "main" {
                webview.state::<mcp::Bridge>().stop();
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<mcp::Bridge>().stop();
            }
        })
        .manage(SerialState::default())
        .invoke_handler(tauri::generate_handler![
            mcp::mcp_start,
            mcp::mcp_stats,
            mcp::mcp_stop,
            mcp::mcp_finish,
            mcp::mcp_claim,
            workspace_files::workspace_pick,
            workspace_files::workspace_source_directory,
            workspace_files::workspace_stamps,
            workspace_files::workspace_read,
            probex_usb::session::probex_session_update,
            probex_usb::session::probex_live_watch,
            probex_usb::executor::probex_evaluate,
            debug_image::probex_index_elf,
            debug_image::probex_finish_elf,
            debug_image::probex_debug_stops,
            debug_image::probex_source_plan,
            debug_image::probex_source_file,
            trace::trace_io,
            probex_usb::trace_rtt,
            probex_usb::probex_ob_capture,
            probex_usb::probex_debug_state,
            probex_usb::probex_native_snapshot,
            probex_usb::probex_programming,
            cortex_engine::cortex_program,
            cortex_engine::cortex_program_progress,
            cortex_engine::cortex_cancel_program,
            cortex_engine::cortex_catalog_search,
            cortex_engine::cortex_catalog_search_all,
            cortex_engine::cortex_pack_import,
            cortex_engine::cortex_pack_list,
            cortex_engine::cortex_pack_delete,
            cortex_engine::cortex_query_pending,
            cortex_engine::cortex_query_answer,
            cortex_engine::cortex_security_snapshot,
            cortex_engine::cortex_debug_arm,
            cortex_engine::cortex_pick_support_directory,
            cortex_engine::cortex_pick_image_file,
            probex_usb::probex_cancel_monitor,
            probex_v2_list_devices,
            probex_v2_open,
            probex_v2_send,
            probex_v2_close,
            probex_gdb_server_start,
            probex_gdb_server_stop,
            probex_gdb_server_status,
            probex_gdb_update_threads,
            probex_serial_list,
            probex_serial_open,
            probex_serial_write,
            probex_serial_close,
            probex_open_panel_window
        ])
        .build(tauri::generate_context!())
        .expect("error while running ProbeX Insight Desktop")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let usb = app.state::<ProbeXUsbState>();
                if let Err(error) = tauri::async_runtime::block_on(usb.restore_cpu1()) {
                    eprintln!("CPU1 cleanup: {error}");
                }
            }
        });
}
