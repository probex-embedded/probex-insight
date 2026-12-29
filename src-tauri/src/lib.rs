// SPDX-License-Identifier: BSD-3-Clause
mod arm_context;
mod cortex_async;
mod cortex_bridge;
mod cortex_core;
mod cortex_engine;
pub(crate) use probex_cortex::cortex_flash;
pub(crate) use probex_cortex::cortex_patch;
#[cfg(test)]
pub(crate) use probex_cortex::debug_mcu;
mod cortex_lifecycle;
mod cortex_program;
mod cortex_security;
mod debug_engine;
mod debug_eval;
mod debug_image;
mod gdb_server;
pub(crate) use probex_step::hpm_step;
mod lan_discovery;
mod mcp;
mod probe_link;
mod probex_usb;
mod rv32;
mod scope_pages;
mod serial;
mod step_ipc;
pub(crate) use probex_step::thumb_step;
mod trace;
mod updates;
mod usb_bulk;
mod workspace_files;

use gdb_server::{
    probex_gdb_flash_journal, probex_gdb_server_start, probex_gdb_server_status,
    probex_gdb_server_stop, probex_gdb_update_threads, GdbServerState,
};
use probex_usb::{
    probex_v2_close, probex_v2_list_devices, probex_v2_open, probex_v2_send, ProbeXUsbState,
};
use serial::{
    probex_serial_close, probex_serial_list, probex_serial_open, probex_serial_write, SerialState,
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn arm_context_plan(input: arm_context::Input) -> arm_context::Report {
    input.plan()
}

#[derive(serde::Deserialize)]
struct ThumbStepInput {
    #[serde(flatten)]
    stop: thumb_step::Stop,
    flash: Option<thumb_step::FlashView>,
    #[serde(default)]
    memory: Option<Vec<(u32, u32)>>,
}

#[tauri::command]
fn plan_thumb_step(input: ThumbStepInput) -> Option<serde_json::Value> {
    if let Some(view) = input.flash {
        return serde_json::to_value(input.stop.plan_flash(&view)?).ok();
    }
    if let Some(memory) = input.memory {
        let plan = input.stop.plan_with_memory(|addr| {
            memory
                .iter()
                .find_map(|&(a, value)| (a == addr).then_some(value))
        })?;
        return Some(serde_json::json!({
            "after": plan.after,
            "reg_writes": plan.reg_writes,
            "mem_writes": plan.mem_writes.iter().map(|w| serde_json::json!({
                "address": w.address,
                "value": w.value,
            })).collect::<Vec<_>>(),
        }));
    }
    let step = input.stop.plan()?;
    Some(serde_json::json!({
        "after": step.after,
        "writes": step.writes,
    }))
}

#[tauri::command]
fn cortex_probe(input: cortex_flash::ProbeInput) -> Option<cortex_flash::ProbeStep> {
    input.step()
}

#[tauri::command]
fn plan_cortex_pages(
    journal: cortex_flash::Journal,
    checks: [u32; 11],
    live: cortex_flash::Pages,
    restore: bool,
) -> Result<cortex_flash::Plan, String> {
    journal.plan(checks, &live, restore)
}

#[tauri::command]
fn plan_hpm_step(
    pc: u32,
    original: Vec<u8>,
    regs: Vec<u32>,
    andes: bool,
) -> Option<Vec<(u16, u32)>> {
    hpm_step::plan(pc, &original, &regs, andes)
}

#[tauri::command]
fn plan_flash(
    windows: Vec<[u32; 3]>,
    spans: Vec<[u32; 2]>,
) -> Result<Vec<probex_core::flash_map::Piece>, String> {
    probex_core::flash_map::plan(&windows, &spans)
}

#[tauri::command]
fn plan_swo(
    request: probex_core::swo_baud::Request,
) -> Result<probex_core::swo_baud::Plan, String> {
    probex_core::swo_baud::plan(request)
}

#[tauri::command]
fn plan_swo_target_baud(
    request: probex_core::swo_baud::Request,
) -> Result<probex_core::swo_baud::Plan, String> {
    probex_core::swo_target::plan_baud(request)
}

#[tauri::command]
fn swo_trace_gate(demcr: u32) -> Result<Option<probex_core::swo_target::Edit>, String> {
    probex_core::swo_target::trace_gate(demcr)
}

#[tauri::command]
fn plan_swo_target(
    request: probex_core::swo_baud::Request,
    snapshot: probex_core::swo_target::Snapshot,
) -> Result<probex_core::swo_target::Plan, String> {
    probex_core::swo_target::plan(request, snapshot)
}

#[tauri::command]
fn restore_swo_field(
    edit: probex_core::swo_target::Edit,
    current: u32,
    retain_trace: bool,
) -> Result<u32, String> {
    probex_core::swo_target::restore(&edit, current, retain_trace)
}

#[tauri::command]
fn describe_ap_fault(input: cortex_bridge::ApSnapshotFault) -> Result<String, String> {
    input.describe()
}

#[tauri::command]
fn parse_swo_rates(body: Vec<u8>, max_baud: u32) -> Result<probex_core::swo_baud::Rates, String> {
    probex_core::swo_baud::parse_rates(&body, max_baud)
}

#[derive(Clone, Copy)]
enum PanelWindow {
    Opening { owned: bool, cancelled: bool },
    Open { owned: bool },
    Cancelled(Instant),
}

#[derive(Default)]
struct PanelRegistry(HashMap<String, PanelWindow>);

impl PanelRegistry {
    fn omit_old_tombstones(&mut self) {
        self.0.retain(|_, state| {
            !matches!(state, PanelWindow::Cancelled(at) if at.elapsed() >= Duration::from_secs(120))
        });
    }

    fn remember_cancelled(&mut self, label: String) {
        self.omit_old_tombstones();
        let mut count = 0;
        let oldest = self
            .0
            .iter()
            .filter_map(|(label, state)| {
                if let PanelWindow::Cancelled(at) = state {
                    count += 1;
                    Some((label.clone(), *at))
                } else {
                    None
                }
            })
            .min_by_key(|(_, at)| *at);
        if count >= 256 {
            if let Some((label, _)) = oldest {
                self.0.remove(&label);
            }
        }
        self.0.insert(label, PanelWindow::Cancelled(Instant::now()));
    }

    fn begin(&mut self, label: String, owned: bool) -> Result<(), String> {
        self.omit_old_tombstones();
        if self.0.contains_key(&label) {
            return Err("Panel window already open or cancelled".into());
        }
        self.0.insert(
            label,
            PanelWindow::Opening {
                owned,
                cancelled: false,
            },
        );
        Ok(())
    }

    fn complete(&mut self, label: &str, created: bool) -> bool {
        let Some(PanelWindow::Opening { owned, cancelled }) = self.0.get(label).copied() else {
            return false;
        };
        if created {
            // Keep the native window registered until its Destroyed event,
            // even when a cancelled open must immediately destroy its shell.
            self.0.insert(label.to_owned(), PanelWindow::Open { owned });
        } else if cancelled {
            self.remember_cancelled(label.to_owned());
        } else {
            self.0.remove(label);
        }
        created && !cancelled
    }

    fn retire(&mut self, label: &str) {
        match self.0.get_mut(label) {
            Some(PanelWindow::Opening { cancelled, .. }) => *cancelled = true,
            Some(PanelWindow::Open { owned: true }) => self.remember_cancelled(label.to_owned()),
            Some(PanelWindow::Open { owned: false }) => {
                self.0.remove(label);
            }
            _ => {}
        }
    }

    fn recover(&mut self, caller: &str, label: &str, is_open: bool) -> Result<bool, String> {
        if caller != "main"
            || !label
                .strip_prefix("popout-")
                .is_some_and(|id| !id.is_empty())
        {
            return Err("Only the main workbench can recover a detached panel".into());
        }
        match self.0.get_mut(label) {
            Some(PanelWindow::Opening {
                owned: true,
                cancelled,
            }) => {
                *cancelled = true;
                Ok(true)
            }
            Some(PanelWindow::Open { owned: true }) => Ok(true),
            Some(PanelWindow::Cancelled(_)) => Ok(false),
            None if !is_open => {
                // The async open command may not have reached the Rust
                // scheduler yet. Refuse that label if the open arrives late.
                self.remember_cancelled(label.to_owned());
                Ok(false)
            }
            _ => Err("Not a detachable workbench panel window".into()),
        }
    }
}

#[derive(Default)]
struct DetachedWindows(Mutex<PanelRegistry>);

// A detached panel must fit the same half-screen width as the workbench.
fn panel_min_width(config: &tauri::Config) -> f64 {
    config
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .and_then(|window| window.min_width)
        .unwrap_or(480.0)
}

#[tauri::command]
// Named Tauri IPC arguments are part of the frontend contract.
#[allow(clippy::too_many_arguments)]
async fn probex_open_panel_window(
    window: tauri::WebviewWindow,
    detached: tauri::State<'_, DetachedWindows>,
    label: String,
    title: String,
    url_path: String,
    width: Option<f64>,
    height: Option<f64>,
    recoverable: Option<bool>,
) -> Result<(), String> {
    let app = window.app_handle();
    let recoverable = recoverable.unwrap_or(false);
    if recoverable && window.label() != "main" {
        return Err("Only the main window can detach workbench panels".into());
    }
    if app.get_webview_window("main").is_none() {
        return Err("Main workbench window closed".into());
    }
    let safe_label = if label.starts_with("popout-") {
        label
    } else {
        format!("popout-{label}")
    };

    if let Some(existing) = app.get_webview_window(&safe_label) {
        if recoverable {
            return Err("A panel window already uses this label".into());
        }
        return existing.set_focus().map_err(|e| e.to_string());
    }
    detached
        .0
        .lock()
        .map_err(|_| "Detached window registry unavailable")?
        .begin(safe_label.clone(), recoverable)?;

    let created = WebviewWindowBuilder::new(app, &safe_label, WebviewUrl::App(url_path.into()))
        .title(format!("ProbeX Insight — {title}"))
        .inner_size(width.unwrap_or(920.0), height.unwrap_or(620.0))
        .min_inner_size(panel_min_width(app.config()), 360.0)
        .resizable(true)
        .build();
    let committed = detached
        .0
        .lock()
        .map_err(|_| "Detached window registry unavailable")?
        .complete(&safe_label, created.is_ok());
    let child = created.map_err(|error| format!("创建独立面板窗口失败: {error}"))?;
    // Async IPC can race explicit cancellation or owner shutdown. The
    // renderer may never have connected, so close at the native layer.
    if !committed || app.get_webview_window("main").is_none() {
        child.destroy().map_err(|error| error.to_string())?;
        return Err("Panel window opening cancelled".into());
    }
    Ok(())
}

#[tauri::command]
async fn probex_close_panel_window(window: tauri::WebviewWindow) -> Result<(), String> {
    // A panel may close itself after the main workbench confirms reattach.
    // Never take a label from the caller: do not allow closing the main window
    // or an unrelated popout through this command.
    if !window.label().starts_with("popout-") {
        return Err("Not a panel window".into());
    }
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn probex_recover_panel_window(
    window: tauri::WebviewWindow,
    detached: tauri::State<'_, DetachedWindows>,
    label: String,
) -> Result<(), String> {
    let app = window.app_handle();
    let is_open = app.get_webview_window(&label).is_some();
    let should_close = detached
        .0
        .lock()
        .map_err(|_| "Detached window registry unavailable")?
        .recover(window.label(), &label, is_open)?;
    if should_close {
        // Look up the exact window again after claiming cancellation: it
        // could have appeared between the prior lookup and registry update.
        if let Some(child) = app.get_webview_window(&label) {
            // Queue shell destruction, without involving its renderer. The
            // parent confirms disappearance through the window inventory.
            child.destroy().map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[test]
fn panel_minimum_fits_a_half_screen_at_double_scale() {
    let mut config: tauri::Config =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert!(panel_min_width(&config) <= 1920.0 / 2.0 / 2.0);
    config.app.windows[0].min_width = Some(460.0);
    assert_eq!(panel_min_width(&config), 460.0);
}

#[test]
fn panel_recovery_is_scoped_to_main_owned_detaches() {
    let mut registry = PanelRegistry::default();
    registry.begin("popout-memory-7".into(), true).unwrap();
    registry.begin("popout-scope-copy".into(), false).unwrap();
    assert!(registry.complete("popout-memory-7", true));
    assert!(registry.complete("popout-scope-copy", true));
    assert_eq!(registry.recover("main", "popout-memory-7", true), Ok(true));
    assert!(registry.recover("main", "popout-scope-copy", true).is_err());
    assert!(registry
        .recover("popout-other", "popout-memory-7", true)
        .is_err());
    assert!(registry.recover("main", "main", true).is_err());
    registry.retire("popout-memory-7");
    assert_eq!(
        registry.recover("main", "popout-memory-7", false),
        Ok(false)
    );
}

#[test]
fn panel_recovery_cancels_pending_and_late_native_opens() {
    let mut registry = PanelRegistry::default();
    registry.begin("popout-pending".into(), true).unwrap();
    assert_eq!(registry.recover("main", "popout-pending", false), Ok(true));
    // A shell can appear despite cancellation. The opener must destroy it.
    assert!(!registry.complete("popout-pending", true));
    assert_eq!(registry.recover("main", "popout-pending", true), Ok(true));
    registry.retire("popout-pending");
    assert!(registry.begin("popout-pending".into(), true).is_err());
    // Cancellation delivered before the opening IPC reaches Rust.
    assert_eq!(
        registry.recover("main", "popout-not-started", false),
        Ok(false)
    );
    assert!(registry.begin("popout-not-started".into(), true).is_err());
    registry.begin("popout-other".into(), false).unwrap();
    assert!(registry.recover("main", "popout-other", false).is_err());
    assert!(registry.complete("popout-other", true));
}

#[test]
fn panel_recovery_bounds_tombstones_without_evicting_pending_cancellation() {
    let mut registry = PanelRegistry::default();
    registry.begin("popout-pending".into(), true).unwrap();
    registry.recover("main", "popout-pending", false).unwrap();
    for n in 0..300 {
        registry
            .recover("main", &format!("popout-missing-{n}"), false)
            .unwrap();
    }
    assert_eq!(registry.0.len(), 257);
    assert!(!registry.complete("popout-pending", true));
    registry.0.insert(
        "popout-expired".into(),
        PanelWindow::Cancelled(Instant::now() - Duration::from_secs(121)),
    );
    assert!(registry.begin("popout-expired".into(), true).is_ok());
}

#[tauri::command]
fn probex_panel_windows(app: tauri::AppHandle) -> Vec<String> {
    app.webview_windows()
        .into_keys()
        .filter(|label| label.starts_with("popout-"))
        .collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Pending::default())
        .plugin(step_ipc::StepIpc::default())
        .manage(workspace_files::Files::default())
        .manage(trace::TraceFile::default())
        .manage(ProbeXUsbState::default())
        .manage(GdbServerState::default())
        .manage(DetachedWindows::default())
        .manage(mcp::Bridge::default())
        .on_page_load(|webview, _| {
            if webview.label() == "main" {
                webview.state::<mcp::Bridge>().stop();
            }
        })
        .on_window_event(|window, event| {
            if !matches!(event, tauri::WindowEvent::Destroyed) {
                return;
            }
            if window.label().starts_with("popout-") {
                if let Ok(mut registry) = window.state::<DetachedWindows>().0.lock() {
                    registry.retire(window.label());
                }
            }
            if window.label() == "main" {
                window.state::<mcp::Bridge>().stop();
                // Popouts borrow the main workbench session. Don't leave them
                // alive with stale data once their owning window is gone.
                for (label, popout) in window.app_handle().webview_windows() {
                    if label.starts_with("popout-") {
                        if let Err(error) = popout.destroy() {
                            eprintln!("Failed to close panel window {label}: {error}");
                        }
                    }
                }
            }
        })
        .manage(SerialState::default())
        .manage(lan_discovery::LanDiscoveryState::default())
        .invoke_handler(step_ipc::handler(tauri::generate_handler![
            scope_pages::scope_pages_open,
            scope_pages::scope_pages_append,
            scope_pages::scope_pages_read,
            scope_pages::scope_pages_close,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            plan_hpm_step,
            arm_context_plan,
            plan_thumb_step,
            plan_cortex_pages,
            cortex_probe,
            mcp::mcp_start,
            mcp::mcp_update_policy,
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
            probex_usb::swd_check::probex_swd_check,
            probex_usb::swo_stream::swo_dfp_preview,
            probex_usb::swo_stream::swo_stream_start,
            probex_usb::swo_stream::swo_stream_poll,
            probex_usb::probex_debug_state,
            probex_usb::probex_native_snapshot,
            probex_usb::probex_programming,
            plan_flash,
            plan_swo,
            plan_swo_target_baud,
            swo_trace_gate,
            plan_swo_target,
            restore_swo_field,
            describe_ap_fault,
            parse_swo_rates,
            cortex_engine::cortex_program,
            cortex_engine::cortex_program_progress,
            cortex_engine::cortex_cancel_program,
            cortex_engine::cortex_bundled_targets,
            cortex_engine::cortex_catalog_search,
            cortex_engine::cortex_catalog_search_all,
            cortex_engine::cortex_pack_import,
            cortex_engine::cortex_pack_list,
            cortex_engine::cortex_pack_delete,
            cortex_engine::cortex_query_pending,
            cortex_engine::cortex_query_answer,
            cortex_engine::cortex_security_snapshot,
            cortex_engine::cortex_debug_arm,
            cortex_engine::cortex_lifecycle,
            cortex_engine::cortex_pick_support_directory,
            cortex_engine::cortex_pick_image_file,
            probex_usb::probex_cancel_monitor,
            probex_v2_list_devices,
            probex_v2_open,
            probex_v2_send,
            probex_v2_close,
            lan_discovery::probex_lan_interfaces,
            lan_discovery::probex_lan_scan_start,
            lan_discovery::probex_lan_scan_status,
            lan_discovery::probex_lan_scan_stop,
            lan_discovery::probex_tcp_register_endpoint,
            lan_discovery::probex_tcp_check_endpoint,
            probex_gdb_flash_journal,
            probex_gdb_server_start,
            probex_gdb_server_stop,
            probex_gdb_server_status,
            probex_gdb_update_threads,
            probex_serial_list,
            probex_serial_open,
            probex_serial_write,
            probex_serial_close,
            probex_open_panel_window,
            probex_close_panel_window,
            probex_recover_panel_window,
            probex_panel_windows
        ]))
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

#[cfg(test)]
mod tests {
    use super::{
        parse_swo_rates, plan_swo, plan_swo_target, plan_swo_target_baud, restore_swo_field,
    };
    use serde_json::{from_value, json, to_value};

    #[test]
    fn swo_command_preserves_the_planner_wire_fields() {
        let request = from_value(json!({
            "requested_baud": 8_000_000,
            "max_baud": 8_000_000,
            "actual_baud": 8_000_000,
            "trace_clock_hz": 120_000_000,
            "max_divisor": 8192,
        }))
        .unwrap();
        let plan = plan_swo(request).unwrap();
        // The generic divider preview accepts 120 MHz, the STM32F103ZE does not.
        assert!(plan_swo_target_baud(request).is_err());
        assert_eq!(
            to_value(plan).unwrap(),
            json!({
                "requested_baud": 8_000_000,
                "divisor": 15,
                "target_baud": 8_000_000,
                "actual_baud": 8_000_000,
            })
        );
    }

    #[test]
    fn swo_command_rejects_a_passive_request_above_the_probe_limit() {
        let request = from_value(json!({
            "requested_baud": 10_000_000,
            "max_baud": 8_000_000,
        }))
        .unwrap();
        assert!(plan_swo(request).is_err());
    }

    fn swo_target_plan(actual_baud: u32) -> Result<probex_core::swo_target::Plan, String> {
        let request = from_value(json!({
            "requested_baud": 2_000_000,
            "max_baud": 8_000_000,
            "actual_baud": actual_baud,
            "trace_clock_hz": 72_000_000,
            "max_divisor": 8192,
        }))
        .unwrap();
        let snapshot = from_value(json!({
            "demcr": 0x0100_0000, "dbg_cr": 0, "acpr": 0, "sppr": 1, "ffcr": 0x100,
            "tcr": 0, "ter": 0, "lsr": 0, "devid": 0xca1,
        }))
        .unwrap();
        plan_swo_target(request, snapshot)
    }

    #[test]
    fn swo_target_commands_round_trip_the_prescaler_edit() {
        let plan = to_value(swo_target_plan(2_000_000).unwrap()).unwrap();
        assert_eq!(plan["baud"]["divisor"], 36);
        let acpr = plan["edits"]
            .as_array()
            .unwrap()
            .iter()
            .find(|edit| edit["address"] == 0xe004_0010u32)
            .unwrap();
        assert_eq!(acpr["after"], 35);
        let edit = || from_value(acpr.clone()).unwrap();
        assert_eq!(restore_swo_field(edit(), 35, false).unwrap(), 0);
        assert!(restore_swo_field(edit(), 17, false).is_err());
    }

    #[test]
    fn swo_target_command_rejects_incompatible_receiver_baud() {
        assert!(swo_target_plan(4_000_000).is_err());
    }

    fn mixed_swo_rates() -> Vec<u8> {
        let mut body = vec![1, 6, 1, 1];
        for baud in [10_000u32, 50_000_000, 8_000_000, 50_000_000] {
            body.extend(baud.to_le_bytes());
        }
        body
    }

    #[test]
    fn swo_rates_preserve_the_continuous_limit_and_discrete_rates() {
        let rates = parse_swo_rates(mixed_swo_rates(), 50_000_000).unwrap();
        assert_eq!(
            to_value(rates).unwrap(),
            json!({
                "min_baud": 10_000,
                "max_baud": 50_000_000,
                "continuous_max_baud": 8_000_000,
                "discrete_bauds": [50_000_000],
            })
        );
    }

    #[test]
    fn swo_rates_reject_truncation_and_caps_mismatch() {
        let mut body = mixed_swo_rates();
        body.pop();
        assert!(parse_swo_rates(body, 50_000_000).is_err());
        assert!(parse_swo_rates(mixed_swo_rates(), 8_000_000).is_err());
    }
}
