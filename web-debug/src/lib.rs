// SPDX-License-Identifier: BSD-3-Clause
// Each Web Worker owns one image. Buffers are borrowed by JS only between calls.
#[allow(dead_code, unused_imports)]
#[path = "../../src-tauri/src/debug_image.rs"]
mod debug_image;
use debug_image::{ArmUnwindContext, Context, Image};
use std::cell::RefCell;

#[derive(Default)]
struct Session {
    input: Vec<u8>,
    output: Vec<u8>,
    image: Option<Image>,
}
thread_local! { static SESSION: RefCell<Session> = RefCell::default(); }

#[no_mangle]
pub extern "C" fn reserve_input(size: usize) -> *mut u8 {
    SESSION.with_borrow_mut(|s| {
        s.input.resize(size, 0);
        s.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn index() -> usize {
    SESSION.with_borrow_mut(|s| {
        let bytes = std::mem::take(&mut s.input);
        let Ok((image, metadata)) = debug_image::parse(&bytes, 0) else {
            return 0;
        };
        s.image = Some(image);
        s.output = serde_json::to_vec(&metadata).unwrap_or_default();
        s.output.len()
    })
}

#[derive(serde::Deserialize)]
struct Batch {
    contexts: Vec<Context>,
    context: Option<ArmUnwindContext>,
}

#[no_mangle]
pub extern "C" fn unwind() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some(image) = &s.image else { return 0 };
        let Ok(batch) = serde_json::from_slice::<Batch>(&s.input) else {
            return 0;
        };
        let context = batch.context.unwrap_or_default();
        let stops: Vec<_> = batch
            .contexts
            .into_iter()
            .map(|c| c.evaluate(image, context))
            .collect();
        s.output = serde_json::to_vec(&stops).unwrap_or_default();
        s.output.len()
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    SESSION.with_borrow(|s| s.output.as_ptr())
}

#[allow(dead_code)]
#[path = "../../src-tauri/src/debug_eval.rs"]
mod debug_eval;

#[derive(serde::Deserialize)]
struct PlanRequest {
    pc: u32,
    ra: Option<u32>,
}

#[no_mangle]
pub extern "C" fn plan() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some(image) = &s.image else { return 0 };
        let Ok(req) = serde_json::from_slice::<PlanRequest>(&s.input) else {
            return 0;
        };
        s.output = serde_json::to_vec(&image.plan(req.pc & !1, req.ra)).unwrap_or_default();
        s.output.len()
    })
}

#[derive(serde::Deserialize)]
struct Expression {
    expr: String,
    regs: Vec<u32>,
    memory: Vec<(u32, Vec<u8>)>,
}

#[no_mangle]
pub extern "C" fn evaluate() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Some(image) = &s.image else { return 0 };
        let Ok(req) = serde_json::from_slice::<Expression>(&s.input) else {
            return 0;
        };
        let ctx = debug_eval::Context {
            image: Some(image),
            stop: None,
            regs: &req.regs,
            hits: 0,
            missing: Default::default(),
            memory: req
                .memory
                .iter()
                .map(|(addr, data)| (*addr, data.as_slice()))
                .collect(),
        };
        s.output = serde_json::to_vec(&ctx.eval(&req.expr).ok()).unwrap_or_default();
        s.output.len()
    })
}

use probex_step::hpm_step;

#[no_mangle]
pub extern "C" fn hpm_step() -> usize {
    #[derive(serde::Deserialize)]
    struct Request {
        pc: u32,
        original: Vec<u8>,
        regs: Vec<u32>,
        andes: bool,
    }
    SESSION.with_borrow_mut(|s| {
        let Ok(r) = serde_json::from_slice::<Request>(&s.input) else {
            return 0;
        };
        let effect = hpm_step::plan(r.pc, &r.original, &r.regs, r.andes);
        s.output = serde_json::to_vec(&effect).unwrap_or_default();
        s.output.len()
    })
}

#[path = "../../src-tauri/src/arm_context.rs"]
mod arm_context;
use probex_step::thumb_step;

#[no_mangle]
pub extern "C" fn arm_context_plan() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Ok(input) = serde_json::from_slice::<arm_context::Input>(&s.input) else {
            return 0;
        };
        s.output = serde_json::to_vec(&input.plan()).unwrap_or_default();
        s.output.len()
    })
}

#[no_mangle]
pub extern "C" fn thumb_access() -> usize {
    #[derive(serde::Deserialize)]
    struct Fetch {
        core: thumb_step::Core,
        dhcsr: u32,
        ccr: u32,
    }
    SESSION.with_borrow_mut(|s| {
        let Ok(Fetch { core, dhcsr, ccr }) = serde_json::from_slice::<Fetch>(&s.input) else {
            return 0;
        };
        let mut access = core.access();
        if access != thumb_step::Access::ReadPfr1 && core.fetch_barrier(dhcsr, ccr).is_some() {
            access = thumb_step::Access::Hardware;
        }
        s.output = serde_json::to_vec(&access).unwrap_or_default();
        s.output.len()
    })
}

#[derive(serde::Deserialize)]
struct ThumbStepInput {
    #[serde(flatten)]
    stop: thumb_step::Stop,
    flash: Option<thumb_step::FlashView>,
    #[serde(default)]
    memory: Option<Vec<(u32, u32)>>,
}

#[no_mangle]
pub extern "C" fn thumb_step() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Ok(input) = serde_json::from_slice::<ThumbStepInput>(&s.input) else {
            return 0;
        };
        if let Some(view) = input.flash {
            let Some(plan) = input.stop.plan_flash(&view) else {
                return 0;
            };
            s.output = serde_json::to_vec(&plan).unwrap_or_default();
        } else if let Some(memory) = input.memory {
            let Some(plan) = input.stop.plan_with_memory(|addr| {
                memory
                    .iter()
                    .find_map(|&(a, value)| (a == addr).then_some(value))
            }) else {
                return 0;
            };
            s.output = serde_json::to_vec(&serde_json::json!({
                "after": plan.after,
                "reg_writes": plan.reg_writes,
                "mem_writes": plan.mem_writes.iter().map(|w| serde_json::json!({
                    "address": w.address,
                    "value": w.value,
                })).collect::<Vec<_>>(),
            }))
            .unwrap_or_default();
        } else {
            let Some(step) = input.stop.plan() else {
                return 0;
            };
            s.output = serde_json::to_vec(&serde_json::json!({
                "after": step.after,
                "writes": step.writes,
            }))
            .unwrap_or_default();
        }
        s.output.len()
    })
}

#[path = "../../src-tauri/vendor/probex-backend/crates/probex-cortex/src/cortex_flash.rs"]
mod cortex_flash;
// The planner receives a layout per synchronous request. Only the transport
// can execute an FLM, after resolving the bank against its own catalog.
mod cortex_patch {
    use super::cortex_flash::Generic;
    thread_local! {static LAYOUT: std::cell::RefCell<Option<Generic>>=const {std::cell::RefCell::new(None)};}
    pub fn generic(id: u32) -> Option<Generic> {
        LAYOUT.with_borrow(|p| p.as_ref().filter(|p| p.part == id).cloned())
    }
    pub fn set(p: Option<Generic>) {
        LAYOUT.set(p);
    }
}
#[derive(serde::Deserialize)]
struct Probe {
    #[serde(flatten)]
    input: cortex_flash::ProbeInput,
    generic: Option<cortex_flash::Generic>,
}
// Keep the step planner independent of the DFP parser and bundled catalog.
#[allow(dead_code)]
#[path = "../../src-tauri/vendor/probex-backend/crates/probex-cortex/src/debug_mcu.rs"]
pub(crate) mod debug_mcu;
#[derive(serde::Deserialize)]
struct FlashInput {
    generic: Option<cortex_flash::Generic>,
    journal: cortex_flash::Journal,
    checks: [u32; 11],
    live: cortex_flash::Pages,
    restore: bool,
}
#[no_mangle]
pub extern "C" fn cortex_probe() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Ok(input) = serde_json::from_slice::<Probe>(&s.input) else {
            return 0;
        };
        cortex_patch::set(input.generic);
        s.output = serde_json::to_vec(&input.input.step()).unwrap_or_default();
        s.output.len()
    })
}
#[no_mangle]
pub extern "C" fn cortex_pages() -> usize {
    SESSION.with_borrow_mut(|s| {
        let Ok(req) = serde_json::from_slice::<FlashInput>(&s.input) else {
            return 0;
        };
        cortex_patch::set(req.generic);
        let result = req.journal.plan(req.checks, &req.live, req.restore);
        s.output = serde_json::to_vec(&result).unwrap_or_default();
        s.output.len()
    })
}
