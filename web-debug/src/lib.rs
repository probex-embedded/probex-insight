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

#[path = "../../src-tauri/src/hpm_step.rs"]
mod hpm_step;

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
