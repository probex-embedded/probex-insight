// SPDX-License-Identifier: BSD-3-Clause
//! Each worker owns one instance. Only host callbacks may access memory
//! during a suspended program operation.
#[allow(dead_code)]
#[path = "../../src-tauri/src/cortex_bridge.rs"]
mod cortex_bridge;
#[path = "../../src-tauri/src/cortex_core.rs"]
mod cortex_core;
pub(crate) use probex_cortex::cortex_flash;
pub(crate) use probex_cortex::cortex_patch;
#[path = "../../src-tauri/src/cortex_lifecycle.rs"]
mod cortex_lifecycle;
#[path = "../../src-tauri/src/cortex_program.rs"]
mod cortex_program;
pub(crate) use probex_step::thumb_step;
#[path = "../../src-tauri/src/cortex_engine/breakpoints.rs"]
mod breakpoints;
mod debug;

use cortex_bridge::{ArmExchange, ExchangeReply};
use probex_cortex::{
    catalog::Catalog,
    programmer::{Progress, QueryKind},
};
use serde_json::json;
use std::cell::RefCell;

#[link(wasm_import_module = "env")]
extern "C" {
    fn exchange(
        tunnel: u32,
        opcode: u32,
        input: *const u8,
        len: usize,
        timeout_ms: u32,
        output: *mut u8,
        capacity: usize,
    ) -> i32;
    fn cancelled() -> i32;
    fn notify(ptr: *const u8, size: usize);
    fn query(ptr: *const u8, size: usize, timeout_ms: f64) -> f64;
}

struct WebUsb;
impl ArmExchange for WebUsb {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout: u64,
    ) -> Result<ExchangeReply, String> {
        // Byte zero is the firmware status, including partial DAP failures.
        let mut reply = vec![0u8; 8181];
        // SAFETY: input and output stay live and disjoint while the host waits
        // for exactly one USB reply. No other Wasm export runs in that time.
        let len = unsafe {
            exchange(
                tunnel.into(),
                opcode.into(),
                body.as_ptr(),
                body.len(),
                timeout.try_into().map_err(|_| "Invalid USB timeout")?,
                reply.as_mut_ptr(),
                reply.len(),
            )
        };
        if len < 1 || len as usize > reply.len() {
            return Err("WebUSB exchange failed".into());
        }
        Ok(ExchangeReply {
            status: reply[0],
            body: reply[1..len as usize].to_vec(),
        })
    }
}

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn reserve_input(size: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|data| {
        data.resize(size, 0);
        data.as_mut_ptr()
    })
}

fn emit(value: &impl serde::Serialize) {
    let data = serde_json::to_vec(value).expect("serializable host event");
    // SAFETY: the worker copies the bytes before returning.
    unsafe { notify(data.as_ptr(), data.len()) }
}

#[no_mangle]
pub extern "C" fn catalog() {
    emit(&cortex_program::bundled_targets(&Catalog::bundled_shared()));
}

// Pure address planning, available even without USB or JSPI.
#[no_mangle]
pub extern "C" fn plan_flash() {
    #[derive(serde::Deserialize)]
    struct Request {
        windows: Vec<[u32; 3]>,
        spans: Vec<[u32; 2]>,
    }
    let result = serde_json::from_slice::<Request>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|req| probex_core::flash_map::plan(&req.windows, &req.spans));
    emit(&result);
}

#[no_mangle]
pub extern "C" fn plan_swo() {
    let result = serde_json::from_slice::<probex_core::swo_baud::Request>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(probex_core::swo_baud::plan);
    emit(&result);
}

#[no_mangle]
pub extern "C" fn plan_swo_target_baud() {
    let result = serde_json::from_slice::<probex_core::swo_baud::Request>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(probex_core::swo_target::plan_baud);
    emit(&result);
}

#[no_mangle]
pub extern "C" fn swo_trace_gate() {
    let result = serde_json::from_slice::<u32>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(probex_core::swo_target::trace_gate);
    emit(&result);
}

#[no_mangle]
pub extern "C" fn plan_swo_target() {
    #[derive(serde::Deserialize)]
    struct Input {
        request: probex_core::swo_baud::Request,
        snapshot: probex_core::swo_target::Snapshot,
    }
    let result = serde_json::from_slice::<Input>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|input| probex_core::swo_target::plan(input.request, input.snapshot));
    emit(&result);
}

#[no_mangle]
pub extern "C" fn restore_swo_field() {
    #[derive(serde::Deserialize)]
    struct Input {
        edit: probex_core::swo_target::Edit,
        current: u32,
        retain_trace: bool,
    }
    let result = serde_json::from_slice::<Input>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|input| {
            probex_core::swo_target::restore(&input.edit, input.current, input.retain_trace)
        });
    emit(&result);
}

#[no_mangle]
pub extern "C" fn describe_ap_fault() {
    let result = serde_json::from_slice::<cortex_bridge::ApSnapshotFault>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(cortex_bridge::ApSnapshotFault::describe);
    emit(&result);
}

#[no_mangle]
pub extern "C" fn parse_swo_rates() {
    #[derive(serde::Deserialize)]
    struct Request {
        body: Vec<u8>,
        max_baud: u32,
    }
    let result = serde_json::from_slice::<Request>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|req| probex_core::swo_baud::parse_rates(&req.body, req.max_baud));
    emit(&result);
}

fn ask(q: probex_cortex::programmer::DfpQuery) {
    let mut value = match q.kind {
        QueryKind::Choices(options) => json!({"kind":"choices","choices":options}),
        QueryKind::Value(default) => {
            json!({"kind":"value","choices":[],"defaultValue":default})
        }
    };
    value["message"] = json!(q.message);
    let data = serde_json::to_vec(&value).unwrap();
    // SAFETY: the host reads the question before suspending.
    let answer = unsafe {
        query(
            data.as_ptr(),
            data.len(),
            q.deadline
                .saturating_duration_since(probex_core::clock::Instant::now())
                .as_secs_f64()
                * 1000.0,
        )
    };
    if (0.0..=9007199254740991.0).contains(&answer) && answer.fract() == 0.0 {
        let _ = q.answer.send(answer as u64);
    }
}

fn run() -> Result<(), String> {
    let bytes = INPUT.take();
    let request: cortex_program::CortexProgramRequest =
        serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    drop(bytes);
    if request.session_id != 0 {
        return Err("Unexpected native session for WebUSB".into());
    }
    let mut transferred = 0;
    let mut stage = "Attach";
    cortex_program::run_program(
        request,
        None,
        WebUsb,
        |p| match p {
            Progress::Stage(name, current, total) => {
                stage = name;
                emit(
                    &json!({"kind":"stage","stage":stage,"current":current,"total":total,"bytesDone":transferred}),
                );
            }
            Progress::TransferredBytes(bytes) => {
                transferred += bytes;
                emit(
                    &json!({"kind":"bytes","stage":stage,"current":0,"total":1,"bytesDone":transferred}),
                );
            }
            Progress::Message(message) => emit(
                &json!({"kind":"message","stage":stage,"current":0,"total":1,"bytesDone":transferred,"message":message}),
            ),
            Progress::Query(q) => ask(q),
        },
        // SAFETY: The worker reads its cancellation flag synchronously without
        // accessing Wasm memory or calling back into this instance.
        || unsafe { cancelled() != 0 },
    )
}

#[no_mangle]
pub extern "C" fn program() {
    emit(&json!({"complete":true,"error":run().err()}));
}

thread_local! {
    static DEBUG: RefCell<Option<cortex_lifecycle::Lifecycle>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn lifecycle() {
    let result = serde_json::from_slice(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|command| {
            DEBUG.with_borrow_mut(|state| {
                use cortex_lifecycle::Command;
                let disconnect = matches!(command, Command::Disconnect);
                if (disconnect || matches!(command, Command::ResetHalt))
                    && !breakpoints::arm_points(debug::SESSION).is_empty()
                {
                    return Err("Clear breakpoints before disconnect or reset".into());
                }
                let value =
                    cortex_lifecycle::Lifecycle::execute(state, command, None, || WebUsb, ask)?;
                if disconnect {
                    breakpoints::forget_thumb_steps(debug::SESSION);
                }
                Ok(value)
            })
        });
    let port = DEBUG.with_borrow(|s| {
        s.as_ref().map(|session| {
            let (ap, _) = session.debug_port();
            match session.route {
                Some(route) => json!({"ap":ap,"kind":"apv2","base":route.port.base}),
                None => json!({"ap":ap,"kind":"apv1"}),
            }
        })
    });
    emit(
        &json!({"complete":true,"value":result.as_ref().ok(),"port":port,"error":result.as_ref().err()}),
    );
}

#[no_mangle]
pub extern "C" fn patch() {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Operation {
        Patch(cortex_patch::Request),
        Store {
            part: u32,
            address: u32,
            data: Vec<u8>,
        },
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        clock_hz: u32,
        jtag: bool,
        #[serde(default)]
        ap: u8,
        patch: Operation,
    }
    let result = serde_json::from_slice::<Input>(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(|req| {
            use probex_cortex::programmer::{Arm, ArmLink};
            let link = if req.jtag {
                ArmLink::Jtag { bypass_ir_bits: 0 }
            } else {
                ArmLink::Swd
            };
            let mut arm = Arm::from_wire(
                Box::new(cortex_bridge::CortexWireBridge::new(WebUsb)),
                req.clock_hz,
                link,
                req.ap,
                None,
            );
            match req.patch {
                Operation::Patch(request) => cortex_patch::execute(&mut arm, request),
                Operation::Store {
                    part,
                    address,
                    mut data,
                } => arm.thumb_store(part, address, &mut data),
            }
        });
    emit(&json!({"complete":true,"value":0,"error":result.err()}));
}
