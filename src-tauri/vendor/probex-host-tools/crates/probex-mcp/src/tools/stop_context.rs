// SPDX-License-Identifier: BSD-3-Clause
//! A bounded stopped-hart report. Resolve fixed paths before run control and live locations only at the stopped PC.
use std::sync::Arc;

use super::stop_pointers::{Batch, Limits, Path};
use probex_proto::{IpcRequest, IpcResponse, SessionId};
use probex_runtime::{DebugError, RiscvStopContext, RuntimeClient};
use probex_symbols::elf::{FrameValue, FrameVariable, ScopeSelection};
use probex_symbols::{ElfImage, Location, Scalar, SymbolError};
use serde_json::{json, Value};

use super::{core_mem::debug_error, semantic::symbol_error, ToolError};
use crate::parse;
use crate::state::{SymbolBinding, WalkPlan};

fn selection<'a>(args: &'a Value, key: &str) -> Result<Option<Vec<&'a str>>, ToolError> {
    let Some(list) = args.get(key) else {
        return Ok(None);
    };
    let items = list
        .as_array()
        .filter(|items| items.len() <= 16)
        .ok_or_else(|| ToolError::invalid_params(format!("expected up to 16 names for {key}")))?;
    let mut names = Vec::new();
    for item in items {
        let name = item
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 256)
            .ok_or_else(|| ToolError::invalid_params(format!("invalid name in {key}")))?;
        if !names.contains(&name) {
            names.push(name);
        }
    }
    Ok(Some(names))
}

pub(super) fn unavailable(reason: &str) -> Value {
    let hint=match reason {
        "null_pointer"=>Some("Check the pointer initialization at this stop"),
        "pointer_range_required"|"pointer_out_of_range"=>Some("Include only verified CPU RAM in pointer_ranges, covering the pointer target and full aligned read"),
        "pointer_budget_exceeded"=>Some("Request fewer fields or raise pointer_bytes up to 1024"),
        _=>None,
    };
    if let Some(hint) = hint {
        return json!({"error":{"code":reason,"message":"Pointer read blocked","hint":hint}});
    }
    json!({"error":{"code":reason,"message":"No readable scalar at this PC","hint":"Check the matching debug ELF, lexical scope and optimization level"}})
}

pub(super) fn immediate(v: u64, scalar: Scalar) -> Value {
    let loc = Location {
        address: 0,
        scalar,
        bit_offset: None,
        bit_width: None,
    };
    decoded(loc, &v.to_le_bytes()[..scalar.size() as usize])
}

pub(super) fn decoded(loc: Location, raw: &[u8]) -> Value {
    let value = match (loc.scalar, loc.bit_width, raw.try_into()) {
        (Scalar::U64, None, Ok(word)) => json!(u64::from_le_bytes(word).to_string()),
        (Scalar::I64, None, Ok(word)) => json!(i64::from_le_bytes(word).to_string()),
        _ => json!(loc.decode(raw)),
    };
    json!({"scalar":loc.scalar,"value":value,"raw_hex":parse::encode_hex(raw)})
}

fn scope_requests(
    args: &Value,
    depth: usize,
) -> Result<Vec<(usize, ScopeSelection<'_>)>, ToolError> {
    fn filters(obj: &Value) -> Result<ScopeSelection<'_>, ToolError> {
        let filter = ScopeSelection {
            parameters: selection(obj, "parameters")?,
            locals: selection(obj, "locals")?,
        };
        if !filter.valid() {
            return Err(ToolError::invalid_params(
                "expected a scalar name, member, array index or terminal .* / [*]",
            ));
        }
        Ok(filter)
    }
    let mut scopes = vec![(0, filters(args)?)];
    if let Some(value) = args.get("callers") {
        let callers = value
            .as_array()
            .filter(|v| v.len() <= 4)
            .ok_or_else(|| ToolError::invalid_params("expected up to 4 caller selections"))?;
        for item in callers {
            let index = item["frame"]
                .as_u64()
                .filter(|n| *n > 0 && *n < depth as u64)
                .ok_or_else(|| {
                    ToolError::invalid_params(
                        "caller frame must be at least 1 and less than max_frames",
                    )
                })? as usize;
            if scopes.iter().any(|(n, _)| *n == index)
                || item
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|key| !matches!(key.as_str(), "frame" | "parameters" | "locals"))
            {
                return Err(ToolError::invalid_params(
                    "duplicate frame or unknown caller option",
                ));
            }
            scopes.push((index, filters(item)?));
        }
    }
    Ok(scopes)
}

pub(super) fn output(data: &mut Value, index: usize) -> &mut Value {
    if index == 0 {
        data
    } else {
        &mut data["frames"][index]
    }
}

pub(super) struct Plan<'a> {
    cache: crate::state::WalkPlans,
    key: Value,
    cached: Option<Arc<WalkPlan>>,
    elf: &'a ElfImage,
    variables: Arc<[FrameVariable]>,
    limits: Limits,
    scopes: Vec<(usize, ScopeSelection<'a>)>,
    depth: usize,
}

impl<'a> Plan<'a> {
    pub fn prepare(binding: Option<&'a SymbolBinding>, args: &'a Value) -> Result<Self, ToolError> {
        let depth = parse::opt_u32(args, "max_frames")?.unwrap_or(8);
        if !(1..=32).contains(&depth) {
            return Err(ToolError::invalid_params("max_frames must be 1..32"));
        }
        let names = selection(args, "variables")?.unwrap_or_default();
        let scopes = scope_requests(args, depth as usize)?;
        let limits = Limits::parse(args)?;
        let binding = binding.ok_or_else(|| {
            ToolError::runtime(
                "symbols_not_loaded",
                "No ELF bound to the selected hart",
                Some("Call probex_symbols_load with the matching RISC-V ELF first"),
            )
        })?;
        let elf = &binding.elf;
        if elf.is_arm() {
            return Err(ToolError::invalid_params(
                "breakpoint context requires a RISC-V ELF",
            ));
        }
        // Keep every input to location resolution and access policy in the key.
        // A different selection or range never authorizes a previous plan.
        let key = Value::Object(
            [
                "max_frames",
                "variables",
                "locals",
                "parameters",
                "callers",
                "pointer_ranges",
                "pointer_bytes",
            ]
            .into_iter()
            .filter_map(|k| args.get(k).map(|v| (k.to_owned(), v.clone())))
            .collect(),
        );
        let cache = binding.walk_plans.clone();
        let cached = cache
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, f)| f.clone());
        let variables = match &cached {
            Some(plan) => plan.globals.clone(),
            None => elf.riscv_global_paths(&names).map_err(symbol_error)?.into(),
        };
        Ok(Self {
            cache,
            key,
            cached,
            limits,
            elf,
            variables,
            scopes,
            depth: depth as usize,
        })
    }

    pub fn stack_plan(&self) -> (&[(u32, u32)], u8, Option<&probex_proto::DmFollow>) {
        if self.depth <= 1 {
            return (&[], 0, None);
        }
        (
            self.elf.rv32_frame_ranges(),
            (self.depth - 1).min(8) as u8,
            self.cached.as_ref().map(|p| &p.follow),
        )
    }

    pub fn collect(
        self,
        client: &mut RuntimeClient,
        session: SessionId,
        capture: &RiscvStopContext,
        data: &mut Value,
    ) -> Result<(), ToolError> {
        let reg = |key| {
            capture
                .registers
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, v)| *v)
                .ok_or_else(|| ToolError::runtime("missing_register", key, None))
        };
        let pc = reg("pc")?;
        let stop = capture
            .snapshot
            .stop
            .as_ref()
            .ok_or_else(|| debug_error(DebugError::StopChanged))?;
        data["reason"] = json!(stop.event.reason);
        let mut pairs = capture
            .dm_stop
            .as_ref()
            .map(|d| d.stack.iter())
            .into_iter()
            .flatten();
        let mut used = 0;
        let mut stack_error = None;
        let mut extra_stack = false;
        let (stack, contexts) = self
            .elf
            .unwind_riscv_frames(
                pc,
                reg("sp")?,
                reg("ra")?,
                reg("s0")?,
                self.depth,
                |address, len| {
                    if let Some(&(base, pair)) = pairs.next() {
                        if address != u64::from(base) || len != pair.len() {
                            let msg = "DM stack prefix does not match DWARF";
                            stack_error = Some(ToolError::runtime("invalid_snapshot", msg, None));
                            return Err(SymbolError::TypeMismatch(msg.into()));
                        }
                        used += 1;
                        return Ok(pair.to_vec());
                    }
                    extra_stack = true;
                    read_stack(client, session, address, len).map_err(|e| {
                        let error = SymbolError::TypeMismatch(e.message.clone());
                        stack_error = Some(e);
                        error
                    })
                },
            )
            .map_err(symbol_error)?;
        // Unwinding can return partial frames. A failed target read must
        // still stop collection before any further abstract command.
        if let Some(error) = stack_error {
            return Err(error);
        }
        if let Some(snapshot) = &capture.dm_stop {
            if used != snapshot.stack.len() {
                return Err(ToolError::runtime(
                    "invalid_snapshot",
                    "Unused DM stack records",
                    None,
                ));
            }
            data["dm_snapshot"] = json!({"cause": snapshot.cause, "stack_pairs":used});
        }
        let lookups: Vec<_> = stack
            .frames
            .iter()
            .enumerate()
            .map(|(index, frame)| frame.pc - 2 * u64::from(index != 0))
            .collect();
        // Only reuse resolved locations after the live unwind agrees, including
        // saved register locations and CFA. A PC alone is insufficient.
        let matching = self
            .cached
            .as_ref()
            .filter(|plan| !extra_stack && plan.contexts == contexts && plan.pcs == lookups);
        let sources: Arc<[_]> = match matching {
            Some(plan) => plan.sources.clone(),
            None => self.elf.symbolize_addrs(&lookups).into(),
        };
        let mut frames = Vec::new();
        for (frame, source) in stack.frames.iter().zip(sources.iter()) {
            frames.push(json!({
                "pc": format!("0x{:08x}",frame.pc),
                "sp": format!("0x{:08x}",frame.sp),
                "source": source
            }));
        }
        data["frames"] = Value::Array(frames);
        data["unwind_confidence"] = json!(stack.confidence.as_str());
        if let Some(reason) = stack.stop_reason {
            data["unwind_stop_reason"] = json!(reason);
        }
        let mut batch = Batch::with_dm(self.limits, capture.dm_stop.is_some());
        data["variables"] = json!({});
        let mut requested = Vec::new();
        let mut indices = Vec::new();
        for (i, selection) in &self.scopes {
            let Some(frame) = contexts.get(*i) else {
                data["caller_errors"][i.to_string()] = unavailable("frame_unavailable");
                continue;
            };
            let out = output(data, *i);
            out["locals"] = json!({});
            out["parameters"] = json!({});
            if selection.locals.as_deref() == Some(&[])
                && selection.parameters.as_deref() == Some(&[])
            {
                continue;
            }
            indices.push(*i);
            requested.push((frame, selection));
        }
        let values: Arc<[_]> = match matching {
            Some(plan) => plan.scopes.clone(),
            None => match self.elf.riscv_scopes(&requested) {
                Ok(values) => values.into(),
                Err(e) => {
                    data["scope_error"] = symbol_error(e).to_mcp_value();
                    Arc::from([])
                }
            },
        };
        let mut selected = Vec::new();
        if self.variables.len() > 16 {
            data["variables_truncated"] = json!(true);
        }
        for var in self.variables.iter().take(16) {
            selected.push((
                Path {
                    frame: 0,
                    group: "variables",
                    name: &var.name,
                    hops: &var.indirect,
                },
                var.value,
            ));
        }
        for (i, result) in indices.into_iter().zip(values.iter()) {
            let out = output(data, i);
            let vars = match result {
                Ok(vars) => vars,
                Err(e) => {
                    out["scope_error"] =
                        ToolError::runtime("scope_unavailable", e.to_string(), None).to_mcp_value();
                    continue;
                }
            };
            for (parameter, key) in [(true, "parameters"), (false, "locals")] {
                for (n, var) in vars.iter().filter(|v| v.parameter == parameter).enumerate() {
                    if n == 16 {
                        out[format!("{key}_truncated")] = json!(true);
                        break;
                    }
                    selected.push((
                        Path {
                            frame: i,
                            group: key,
                            name: &var.name,
                            hops: &var.indirect,
                        },
                        var.value,
                    ));
                }
            }
        }
        let mut regs = std::collections::BTreeMap::from([(0, 0u64)]);
        for (number, name) in [(1, "ra"), (2, "sp"), (8, "s0"), (10, "a0"), (11, "a1")] {
            if let Ok(v) = reg(name) {
                regs.insert(number, v);
            }
        }
        for (path, value) in selected {
            let item = match value {
                FrameValue::Aggregate(kind) => json!({"kind":kind,"expandable":true}),
                FrameValue::Register(..) if path.frame != 0 => {
                    unavailable("caller_register_unavailable")
                }
                FrameValue::Stack(loc) => {
                    batch.root(path, loc);
                    continue;
                }
                FrameValue::Unavailable(reason) => unavailable(reason),
                FrameValue::Register(n, scalar) => match regs.get(&n) {
                    Some(&v) if !path.hops.is_empty() => {
                        batch.follow(data, path, v);
                        continue;
                    }
                    Some(&v) => {
                        let mut item = immediate(v, scalar);
                        item["register"] = json!(format!("x{n}"));
                        item
                    }
                    None => {
                        batch.register(path, n, scalar);
                        continue;
                    }
                },
                FrameValue::Constant(v, _) if !path.hops.is_empty() => {
                    batch.follow(data, path, v);
                    continue;
                }
                FrameValue::Constant(v, scalar) => immediate(v, scalar),
            };
            path.set(data, item);
        }
        if let Some(walk) = capture.dm_stop.as_ref().and_then(|d| d.walk.as_deref()) {
            let guard = self
                .cached
                .as_ref()
                .ok_or_else(|| debug_error(DebugError::StopChanged))?;
            batch.prefetched = Some((guard.follow.walk.clone(), walk.clone()));
        }
        let compiled = batch.collect(client, session, data)?;
        if client.debug_stop_snapshot(session).map_err(debug_error)? != capture.snapshot {
            return Err(debug_error(DebugError::StopChanged));
        }
        if let (Some(snapshot), Some(walk)) = (&capture.dm_stop, compiled) {
            if !extra_stack
                && !snapshot.stack.is_empty()
                && stack.confidence.as_str() == "dwarf_cfi_verified"
                && values.len() == requested.len()
                && values.iter().all(Result::is_ok)
            {
                let follow = probex_proto::DmFollow {
                    regs: snapshot.regs,
                    pairs: snapshot.stack.iter().map(|(_, v)| *v).collect(),
                    walk,
                };
                if matching.is_some_and(|plan| plan.follow == follow) {
                    return Ok(());
                }
                let plan = Arc::new(WalkPlan {
                    follow,
                    globals: self.variables,
                    contexts,
                    pcs: lookups,
                    sources,
                    scopes: values,
                });
                let mut cache = self.cache.lock().unwrap();
                cache.retain(|(k, _)| *k != self.key);
                if cache.len() >= 4 {
                    cache.remove(0);
                }
                cache.push((self.key, plan));
            }
        }
        Ok(())
    }
}

fn read_stack(
    client: &mut RuntimeClient,
    session: SessionId,
    addr: u64,
    len: usize,
) -> Result<Vec<u8>, ToolError> {
    // DWARF addresses are CPU addresses. SBA can use a different RAM alias.
    if len == 0 || len > 256 || len % 4 != 0 || addr % 4 != 0 || addr > (1u64 << 32) - len as u64 {
        return Err(ToolError::runtime(
            "address_out_of_range",
            "invalid CPU memory span",
            None,
        ));
    }
    match client
        .request(&IpcRequest::ReadDmVector {
            session,
            mask: 0,
            spans: vec![(addr as u32, len as u16)],
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::DmVector {
            data, registers, ..
        } if registers.is_empty() && data.len() == len => Ok(data),
        IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        _ => Err(ToolError::runtime(
            "incomplete_memory",
            "missing or short memory response",
            None,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{
        Attribution, ObservedStop, StopEvent, StopReason, StopSnapshot, TargetState,
    };

    #[test]
    fn cached_walk_is_scoped_to_binding_selection_and_pointer_policy() {
        let mut binding = SymbolBinding {
            walk_plans: Default::default(),
            elf_path: Default::default(),
            svd_path: None,
            elf: ElfImage::parse(include_bytes!("../../tests/fixtures/riscv32.dat").to_vec())
                .unwrap(),
            svd: None,
            rtt: None,
        };
        let args = json!({"locals":["p.field"], "pointer_bytes":8,
                          "pointer_ranges":[{"address":4096,"length":16}]});
        let first = Plan::prepare(Some(&binding), &args).unwrap();
        assert!(first.stack_plan().2.is_none());
        let saved = Arc::new(WalkPlan {
            follow: probex_proto::DmFollow {
                regs: [0; 8],
                pairs: vec![[0; 8]],
                walk: probex_proto::DmWalk {
                    mask: 0,
                    spans: vec![],
                    budget: 8,
                    ranges: vec![(4096, 16)],
                    paths: vec![],
                },
            },
            globals: first.variables,
            contexts: vec![],
            pcs: vec![],
            sources: Arc::from([]),
            scopes: Arc::from([]),
        });
        binding.walk_plans.lock().unwrap().push((first.key, saved));
        assert!(Plan::prepare(Some(&binding), &args)
            .unwrap()
            .stack_plan()
            .2
            .is_some());
        for (key, value) in [
            ("locals", json!(["p.other"])),
            ("callers", json!([{"frame":1,"parameters":[]}])),
            ("pointer_bytes", json!(4)),
            ("pointer_ranges", json!([{"address":4096,"length":8}])),
        ] {
            let mut different = args.clone();
            different[key] = value;
            assert!(Plan::prepare(Some(&binding), &different)
                .unwrap()
                .cached
                .is_none());
        }
        binding.walk_plans = Default::default();
        assert!(Plan::prepare(Some(&binding), &args)
            .unwrap()
            .cached
            .is_none());
    }

    #[test]
    fn scope_paths_and_frame_indices_are_checked_before_control() {
        let ok = json!({"locals":["p.*","p.v[2]","bins[*]"],"callers":[{"frame":1,"locals":[]}]});
        assert_eq!(scope_requests(&ok, 2).unwrap().len(), 2);
        for bad in [
            json!({"callers":[{"frame":0}]}),
            json!({"callers":[{"frame":2}]}),
            json!({"callers":[{"frame":1},{"frame":1}]}),
            json!({"callers":[{"frame":1,"local":["x"]}]}),
            json!({"locals":["array[-1]"]}),
            json!({"callers":[{"frame":1,"parameters":["p[*].value"]}]}),
        ] {
            assert!(scope_requests(&bad, 2).is_err(), "{bad}");
        }
    }

    #[test]
    fn adjacent_values_share_one_cpu_read_and_a_changed_stop_is_rejected() {
        let elf =
            ElfImage::parse(include_bytes!("../../tests/fixtures/riscv32.dat").to_vec()).unwrap();
        let location = |address| Location {
            address,
            scalar: Scalar::U32,
            bit_offset: None,
            bit_width: None,
        };
        let capture = RiscvStopContext {
            dm_stop: None,
            hart: 0,
            stop_id: 7,
            registers: vec![
                ("sp", 0x3000),
                ("ra", 0x2000),
                ("s0", 0x3010),
                ("pc", 0x1000),
            ],
            snapshot: StopSnapshot {
                hart: 0,
                context_revision: Some(10),
                state: TargetState::Halted,
                stop: Some(ObservedStop {
                    id: 7,
                    event: StopEvent {
                        hart: 0,
                        reason: StopReason::TriggerHit,
                        pc: Some(0x1000),
                        at: 123,
                        cycle: None,
                        attribution: Attribution::Unavailable,
                    },
                }),
            },
        };
        for changed in [false, true] {
            let mut snapshot = capture.snapshot.clone();
            if changed {
                snapshot.context_revision = Some(11);
            }
            let mut client = RuntimeClient::with_responder(move |request, _| match request {
                IpcRequest::ReadDmVector { mask: 0, spans, .. } if spans == &[(0x100, 8)] => {
                    IpcResponse::DmVector {
                        native: true,
                        registers: vec![],
                        data: vec![7, 0, 0, 0, 8, 0, 0, 0],
                    }
                }
                IpcRequest::GetStopSnapshot { .. } => IpcResponse::StopSnapshot {
                    snapshot: snapshot.clone(),
                },
                _ => panic!("unexpected {request:?}"),
            });
            let plan = Plan {
                cache: Default::default(),
                key: Value::Null,
                cached: None,
                elf: &elf,
                limits: Limits::parse(&json!({})).unwrap(),
                variables: [("a", 0x100), ("b", 0x104)]
                    .into_iter()
                    .map(|(name, a)| FrameVariable {
                        name: name.into(),
                        parameter: false,
                        value: FrameValue::Stack(location(a)),
                        indirect: vec![],
                    })
                    .collect(),
                scopes: vec![(0, ScopeSelection::default())],
                depth: 8,
            };
            let mut value = json!({});
            let result = plan.collect(&mut client, SessionId(1), &capture, &mut value);
            if changed {
                assert_eq!(result.unwrap_err().code, "stop_changed");
            } else {
                result.unwrap();
                assert_eq!(value["variables"]["a"]["value"], 7.0);
                assert_eq!(value["variables"]["b"]["value"], 8.0);
                assert_eq!(value["frames"].as_array().unwrap().len(), 1);
                assert_eq!(value["unwind_confidence"], "pc_lr_only");
            }
        }
    }
}
