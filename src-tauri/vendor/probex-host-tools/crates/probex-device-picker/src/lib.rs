// SPDX-License-Identifier: BSD-3-Clause

#[cfg(feature = "gui")]
use std::cell::RefCell;
#[cfg(feature = "gui")]
use std::process::Command;
#[cfg(feature = "gui")]
use std::rc::Rc;

#[cfg(feature = "gui")]
use eframe::egui;
use probex_proto::TransportType;
#[cfg(feature = "gui")]
use probex_targets::Boards;
use serde::{Deserialize, Serialize};

#[derive(Default, Serialize, Deserialize)]
pub struct Options {
    pub previous: Option<String>,
    pub hart: u32,
    pub transport: Option<TransportType>,
    pub include_generic: bool,
}

#[cfg(feature = "gui")]
const CHILD_ARG: &str = "--device-picker-child";

pub const GENERIC: &str = "generic";

#[cfg(feature = "gui")]
pub fn display_available() -> bool {
    if cfg!(target_os = "linux") {
        ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
    } else {
        true
    }
}

#[cfg(not(feature = "gui"))]
pub fn display_available() -> bool {
    false
}

#[cfg(not(feature = "gui"))]
pub fn open(_options: &Options) -> Result<Option<String>, String> {
    Err("device picker GUI disabled".into())
}

#[cfg(not(feature = "gui"))]
pub fn run_child() -> Option<Result<(), String>> {
    None
}

#[cfg(feature = "gui")]
fn picker_error(error: impl std::fmt::Display) -> String {
    format!("Could not open the target device window ({error})")
}

#[cfg(feature = "gui")]
pub fn open(options: &Options) -> Result<Option<String>, String> {
    // A native event loop can only be created once per process. Each
    // connection setup gets its own window process and opens no USB session.
    let output = Command::new(std::env::current_exe().map_err(picker_error)?)
        .arg(CHILD_ARG)
        .arg(serde_json::to_string(options).map_err(picker_error)?)
        .output()
        .map_err(picker_error)?;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        return Err(if reason.trim().is_empty() {
            picker_error(output.status)
        } else {
            reason.trim().to_owned()
        });
    }
    let selection = String::from_utf8(output.stdout).map_err(picker_error)?;
    let selection = selection.trim();
    Ok((!selection.is_empty()).then(|| selection.to_owned()))
}

/// Handle the private window subprocess before parsing frontend arguments.
#[cfg(feature = "gui")]
pub fn run_child() -> Option<Result<(), String>> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref()? != CHILD_ARG {
        return None;
    }
    Some((|| {
        let json = args
            .next()
            .and_then(|value| value.into_string().ok())
            .ok_or_else(|| picker_error("missing picker options"))?;
        let options = serde_json::from_str(&json).map_err(picker_error)?;
        if let Some(device) = show(options)? {
            println!("{device}");
        }
        Ok(())
    })())
}

#[cfg(feature = "gui")]
struct Device {
    id: String,
    board: String,
    model: String,
    search: String,
}

#[cfg(feature = "gui")]
fn devices(boards: &Boards, options: &Options) -> Vec<Device> {
    options
        .include_generic
        .then(|| Device {
            id: GENERIC.into(),
            board: "Generic RISC-V".into(),
            model: "No board profile".into(),
            search: "generic risc-v".into(),
        })
        .into_iter()
        .chain(boards.known().into_iter().filter_map(|name| {
            let cores = boards.core_count(name).ok()?;
            let interfaces = boards.connection_transports(name);
            if options.hart >= u32::from(cores)
                || interfaces.is_empty()
                || options
                    .transport
                    .is_some_and(|wire| !interfaces.contains(&wire))
            {
                return None;
            }
            let identity = boards.identity(name).ok()?;
            Some(Device {
                id: name.into(),
                board: name.into(),
                search: format!("{name} {} {}", identity.part_number, identity.family)
                    .to_lowercase(),
                model: identity.part_number,
            })
        }))
        .collect()
}

#[cfg(feature = "gui")]
struct Picker {
    devices: Vec<Device>,
    search: String,
    selection: Option<String>,
    answer: Rc<RefCell<Option<String>>>,
}

#[cfg(feature = "gui")]
impl eframe::App for Picker {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::CentralPanel::default().show(ctx, |ui| {
            ui.heading("Select target device");
            ui.add_space(8.0);
            let field = ui.add_sized(
                [ui.available_width(), 28.0],
                egui::TextEdit::singleline(&mut self.search)
                    .hint_text("Search by board, chip model, or family"),
            );
            if ctx.cumulative_frame_nr() == 0 {
                field.request_focus();
            }
            let search = self.search.to_lowercase();
            let matches: Vec<_> = self
                .devices
                .iter()
                .filter(|device| {
                    search
                        .split_whitespace()
                        .all(|term| device.search.contains(term))
                })
                .collect();
            if field.changed() {
                self.selection = matches.first().map(|device| device.id.clone());
            }

            ui.add_space(8.0);
            ui.separator();
            let mut confirm = false;
            let height = (ui.available_height() - 56.0).max(36.0);
            let mut scroll = egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .max_height(height);
            if field.changed() {
                scroll = scroll.vertical_scroll_offset(0.0);
            }
            scroll.show_rows(ui, 26.0, matches.len(), |ui, range| {
                for device in &matches[range] {
                    let selected = self.selection.as_ref() == Some(&device.id);
                    let row = ui.add_sized(
                        [ui.available_width(), 26.0],
                        egui::Button::selectable(selected, &device.board).right_text(&device.model),
                    );
                    if row.clicked() {
                        self.selection = Some(device.id.clone());
                    }
                    confirm |= row.double_clicked();
                }
            });
            if matches.is_empty() {
                ui.label("No matching devices");
            }

            ui.separator();
            ui.add_space(4.0);
            let enter = ctx.input(|input| input.key_pressed(egui::Key::Enter));
            let mut cancel = ctx.input(|input| input.key_pressed(egui::Key::Escape));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                confirm |= ui
                    .add_enabled(self.selection.is_some(), egui::Button::new("Select"))
                    .clicked();
                cancel |= ui.button("Cancel").clicked();
            });
            if cancel {
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            } else if (confirm || enter) && self.selection.is_some() {
                self.answer.replace(self.selection.clone());
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            }
        });
    }
}

#[cfg(feature = "gui")]
fn show(options: Options) -> Result<Option<String>, String> {
    let boards = Boards::bundled();
    let devices = devices(&boards, &options);
    let selection = options
        .previous
        .filter(|id| devices.iter().any(|device| &device.id == id));
    let answer = Rc::new(RefCell::new(None));
    let picker = Picker {
        devices,
        search: String::new(),
        selection,
        answer: answer.clone(),
    };
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([610.0, 440.0])
            .with_min_inner_size([430.0, 290.0]),
        ..Default::default()
    };
    eframe::run_native(
        "ProbeX Target Device",
        options,
        Box::new(|_| Ok(Box::new(picker))),
    )
    .map_err(picker_error)?;
    Ok(answer.take())
}
