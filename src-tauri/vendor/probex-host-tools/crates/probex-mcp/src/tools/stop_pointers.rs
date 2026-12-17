// SPDX-License-Identifier: BSD-3-Clause
//! Per-stop range checks and batched reads of typed pointer chains.
use super::stop_context::{decoded, immediate, output, unavailable};
use super::ToolError;
use crate::parse;
use probex_proto::{DmPath, DmRoot, DmWalk, DmWalkResult, IpcRequest, IpcResponse, SessionId};
use probex_runtime::RuntimeClient;
use probex_symbols::{Location, Scalar};
use serde_json::{json, Value};
use std::ops::Range;

pub(super) struct Limits {
    ranges: Vec<Range<u64>>,
    limit: u64,
}

impl Limits {
    pub fn parse(args: &Value) -> Result<Self, ToolError> {
        let mut ranges = Vec::new();
        if let Some(v) = args.get("pointer_ranges") {
            let items = v
                .as_array()
                .filter(|list| list.len() <= 4)
                .ok_or_else(|| ToolError::invalid_params("expected up to four pointer_ranges"))?;
            for item in items {
                let start = u64::from(parse::req_u32(item, "address")?);
                let len = u64::from(parse::req_u32(item, "length")?);
                if !(1..=65536).contains(&len) || start + len > 1 << 32 {
                    return Err(ToolError::invalid_params("pointer range must contain 1..65536 bytes within the CPU's 32-bit address space"));
                }
                ranges.push(start..start + len);
            }
        }
        let limit = match args.get("pointer_bytes") {
            None => 256,
            Some(v) => u64::from(parse::parse_u32(v, "pointer_bytes")?),
        };
        if !(1..=1024).contains(&limit) {
            return Err(ToolError::invalid_params("pointer_bytes must be 1..1024"));
        }
        Ok(Self { ranges, limit })
    }

    fn check(&self, ptr: u64, mut field: Location) -> Result<(usize, Location), &'static str> {
        if ptr == 0 {
            return Err("null_pointer");
        }
        if self.ranges.is_empty() {
            return Err("pointer_range_required");
        }
        field.address = ptr
            .checked_add(field.address)
            .filter(|a| *a <= u32::MAX.into())
            .ok_or("pointer_out_of_range")?;
        let (lo, hi) = field.words();
        let index = self
            .ranges
            .iter()
            .position(|r| r.contains(&ptr) && lo >= r.start && hi <= r.end)
            .ok_or("pointer_out_of_range")?;
        Ok((index, field))
    }
}

#[derive(Clone, Copy)]
pub(super) struct Path<'a> {
    pub frame: usize,
    pub group: &'static str,
    pub name: &'a str,
    pub hops: &'a [Location],
}
impl Path<'_> {
    pub fn set(self, data: &mut Value, value: Value) {
        output(data, self.frame)[self.group][self.name] = value;
    }
}

struct Pending<'a> {
    path: Path<'a>,
    loc: Location,
    range: Option<usize>,
}

type Run<'r, 'a> = (u32, u16, &'r [Pending<'a>]);

fn invalid_trace() -> ToolError {
    ToolError::runtime(
        "invalid_snapshot",
        "DM pointer trace differs from the authorized DWARF reads",
        None,
    )
}

fn descriptor(root: DmRoot, path: Path<'_>) -> Result<DmPath, ToolError> {
    let hops = path.hops;
    if hops.is_empty()
        || hops.len() > 3
        || hops[..hops.len() - 1].iter().any(|f| f.scalar.size() != 4)
    {
        return Err(invalid_trace());
    }
    let offsets = hops
        .iter()
        .map(|f| u32::try_from(f.address).map_err(|_| invalid_trace()))
        .collect::<Result<_, _>>()?;
    Ok(DmPath {
        root,
        offsets,
        width: hops[hops.len() - 1].scalar.size() as u8,
    })
}

pub(super) struct Batch<'a> {
    pub(super) prefetched: Option<(DmWalk, DmWalkResult)>,
    compiled: Option<DmWalk>,
    registers: Vec<(Path<'a>, u16, Scalar)>,
    limits: Limits,
    requests: Vec<Pending<'a>>,
    used: u64,
    reads: u32,
    indirect: bool,
    // Capture literal roots until the final direct batch is submitted.
    compiling: bool,
    literals: Vec<(Path<'a>, u64)>,
}
impl<'a> Batch<'a> {
    #[cfg(test)]
    fn new(limits: Limits) -> Self {
        Self::with_dm(limits, false)
    }
    pub fn with_dm(limits: Limits, compiling: bool) -> Self {
        Self {
            prefetched: None,
            compiled: None,
            registers: Vec::new(),
            limits,
            requests: Vec::new(),
            used: 0,
            reads: 0,
            indirect: false,
            compiling,
            literals: Vec::new(),
        }
    }
    pub fn root(&mut self, path: Path<'a>, loc: Location) {
        self.requests.push(Pending {
            path,
            loc,
            range: None,
        });
    }
    pub fn follow(&mut self, data: &mut Value, mut path: Path<'a>, ptr: u64) {
        if self.compiling {
            self.literals.push((path, ptr));
        }
        self.indirect = true;
        let Some((&field, tail)) = path.hops.split_first() else {
            return;
        };
        path.hops = tail;
        match self.limits.check(ptr, field) {
            Ok((i, loc)) => self.requests.push(Pending {
                path,
                loc,
                range: Some(i),
            }),
            Err(reason) => path.set(data, unavailable(reason)),
        }
    }

    pub fn register(&mut self, path: Path<'a>, n: u16, scalar: Scalar) {
        self.registers.push((path, n, scalar));
    }

    fn receive_registers(&mut self, data: &mut Value, values: &[u64], mask: u32) {
        for (path, n, scalar) in std::mem::take(&mut self.registers) {
            let idx = (mask & ((1u32 << n) - 1)).count_ones() as usize;
            let value = values[idx];
            if path.hops.is_empty() {
                let mut item = immediate(value, scalar);
                item["register"] = json!(format!("x{n}"));
                path.set(data, item);
            } else {
                self.follow(data, path, value);
            }
        }
    }

    fn consume(&mut self, data: &mut Value, r: &Pending<'a>, base: u64, bytes: &[u8]) {
        let offset = (r.loc.address - base) as usize;
        let raw = &bytes[offset..offset + r.loc.scalar.size() as usize];
        if r.path.hops.is_empty() {
            let mut item = decoded(r.loc, raw);
            item["address"] = json!(format!("0x{:08x}", r.loc.address));
            r.path.set(data, item);
        } else {
            let mut word = [0; 8];
            word[..raw.len()].copy_from_slice(raw);
            self.follow(data, r.path, u64::from_le_bytes(word));
        }
    }

    fn submit_walk(
        &mut self,
        client: &mut RuntimeClient,
        session: SessionId,
        mask: u32,
        runs: &[Run<'_, 'a>],
        data: &mut Value,
    ) -> Result<DmWalkResult, ToolError> {
        let mut paths = Vec::new();
        for (path, ptr) in std::mem::take(&mut self.literals) {
            paths.push(descriptor(
                DmRoot::Literal(u32::try_from(ptr).map_err(|_| invalid_trace())?),
                path,
            )?);
        }
        for &(path, n, _) in &self.registers {
            if !path.hops.is_empty() {
                let pos = (mask & ((1u32 << n) - 1)).count_ones() * 4;
                paths.push(descriptor(DmRoot::Offset(pos as u16), path)?);
            }
        }
        let reg_bytes = mask.count_ones() * 4;
        let mut pos = reg_bytes;
        let mut spans = Vec::new();
        for &(base, size, items) in runs {
            spans.push((base, size));
            for item in items {
                if !item.path.hops.is_empty() {
                    if item.loc.scalar.size() != 4 {
                        return Err(invalid_trace());
                    }
                    let at = pos + (item.loc.address - u64::from(base)) as u32;
                    paths.push(descriptor(DmRoot::Offset(at as u16), item.path)?);
                }
            }
            pos += u32::from(size);
        }
        let count = paths.len();
        let plan = DmWalk {
            mask,
            spans,
            budget: self.limits.limit as u16,
            ranges: self
                .limits
                .ranges
                .iter()
                .map(|r| (r.start as u32, (r.end - r.start) as u32))
                .collect(),
            paths,
        };
        self.compiling = false;
        self.compiled = Some(plan.clone());
        let receipt = if let Some((expected, result)) = self.prefetched.take() {
            if expected != plan {
                return Err(invalid_trace());
            }
            IpcResponse::DmWalk { result }
        } else {
            client
                .request(&IpcRequest::ReadDmWalk { session, plan })
                .map_err(ToolError::from_client)?
        };
        match receipt {
            IpcResponse::DmWalk { result }
                if result.registers.len() == mask.count_ones() as usize
                    && result.data.len() == (pos - reg_bytes) as usize =>
            {
                data["dm_walk"] = json!({"paths":count,"records":result.records.len()});
                self.receive_registers(data, &result.registers, mask);
                Ok(result)
            }
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            _ => Err(invalid_trace()),
        }
    }

    pub fn collect(
        mut self,
        client: &mut RuntimeClient,
        session: SessionId,
        data: &mut Value,
    ) -> Result<Option<DmWalk>, ToolError> {
        let mut mask = self
            .registers
            .iter()
            .fold(0u32, |m, (_, n, _)| m | (1u32 << n));
        let mut native = 0usize;
        let mut segments = 0usize;
        let mut gprs = 0usize;
        let indirect_count = self.literals.len()
            + self
                .registers
                .iter()
                .filter(|(p, _, _)| !p.hops.is_empty())
                .count()
            + self
                .requests
                .iter()
                .filter(|r| r.range.is_none() && !r.path.hops.is_empty())
                .count();
        // Decide before I/O. Very large selections still use checked vectors.
        self.compiling &= (1..=64).contains(&indirect_count);
        let mut trace = None;
        let has_roots = self.requests.iter().any(|r| r.range.is_none());
        if self.compiling && !has_roots {
            let result = self.submit_walk(client, session, mask, &[], data)?;
            native += 1;
            gprs += result.registers.len();
            trace = Some(result.records.into_iter());
            mask = 0;
        }
        if mask != 0 && !has_roots {
            let names = (0..32)
                .filter(|n| mask & (1 << n) != 0)
                .map(|n| format!("x{n}"))
                .collect();
            match client
                .request(&IpcRequest::ReadRegistersWide { session, names })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::WideValues { values }
                    if values.len() == mask.count_ones() as usize =>
                {
                    self.receive_registers(data, &values, mask)
                }
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                _ => {
                    return Err(ToolError::runtime(
                        "missing_register",
                        "short frame register response",
                        None,
                    ))
                }
            }
            mask = 0;
        }
        // Only indirect, range-checked RAM. Never carry bytes over to another
        // snapshot or use root reads to bypass the pointer budget.
        let mut fetched: Vec<(usize, u64, Vec<u8>)> = Vec::new();
        while !self.requests.is_empty() {
            let mut round = std::mem::take(&mut self.requests);
            round.sort_by_key(|r| (r.range, r.loc.words().0));
            let roots = round.partition_point(|r| r.range.is_none());
            if roots > 0 {
                self.requests = round.split_off(roots);
            } else {
                round.retain(|r| {
                    let (lo, hi) = r.loc.words();
                    if let Some((_, base, bytes)) = fetched.iter().find(|(range, base, bytes)| {
                        Some(*range) == r.range && *base <= lo && hi <= *base + bytes.len() as u64
                    }) {
                        self.consume(data, r, *base, bytes);
                        return false;
                    }
                    true
                });
            }
            let mut rest = round.as_slice();
            // Group only already-authorized spans at this dependency level.
            let mut runs = Vec::new();
            while let Some(first) = rest.first() {
                let (start, mut end) = first.loc.words();
                let room = if first.range.is_some() {
                    (self.limits.limit - self.used).min(256)
                } else {
                    256
                };
                if end - start > room {
                    first.path.set(data, unavailable("pointer_budget_exceeded"));
                    rest = &rest[1..];
                    continue;
                }
                let mut n = 1;
                for r in &rest[1..] {
                    let (lo, hi) = r.loc.words();
                    if r.range != first.range || lo > end || hi - start > room {
                        break;
                    }
                    end = end.max(hi);
                    n += 1;
                }
                if first.range.is_some() {
                    self.used += end - start;
                    self.reads += 1;
                }
                if end > 1u64 << 32 {
                    return Err(ToolError::runtime(
                        "address_out_of_range",
                        "invalid CPU memory span",
                        None,
                    ));
                }
                runs.push((start as u32, (end - start) as u16, &rest[..n]));
                rest = &rest[n..];
            }
            let mut pending = runs.as_slice();
            while !pending.is_empty() {
                let mut spans = Vec::new();
                let mut len = 0usize;
                for &(addr, size, _) in pending.iter().take(32) {
                    if len + usize::from(size) > 1024 {
                        break;
                    }
                    len += usize::from(size);
                    spans.push((addr, size));
                }
                let count = spans.len();
                let bytes = if let Some(records) = trace.as_mut() {
                    // Reconstruct every next hop from the actual receipt. Do
                    // not issue any new target read if a record is missing.
                    let mut bytes = Vec::with_capacity(len);
                    for &(start, size, items) in &pending[..count] {
                        let (range, addr, raw) = records.next().ok_or_else(invalid_trace)?;
                        if Some(usize::from(range)) != items[0].range
                            || addr != start
                            || raw.len() != usize::from(size)
                        {
                            return Err(invalid_trace());
                        }
                        bytes.extend_from_slice(&raw);
                    }
                    segments += count;
                    bytes
                } else if self.compiling && roots > 0 && count == pending.len() {
                    let result = self.submit_walk(client, session, mask, pending, data)?;
                    native += 1;
                    segments += count;
                    gprs += result.registers.len();
                    mask = 0;
                    trace = Some(result.records.into_iter());
                    result.data
                } else {
                    let reply = client
                        .request(&IpcRequest::ReadDmVector {
                            session,
                            mask,
                            spans,
                        })
                        .map_err(ToolError::from_client)?;
                    match reply {
                        IpcResponse::DmVector {
                            native: used,
                            registers,
                            data: bytes,
                        } if bytes.len() == len
                            && registers.len() == mask.count_ones() as usize =>
                        {
                            if used {
                                native += 1;
                            }
                            segments += count;
                            gprs += registers.len();
                            self.receive_registers(data, &registers, mask);
                            mask = 0;
                            bytes
                        }
                        IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                        _ => {
                            return Err(ToolError::runtime(
                                "incomplete_memory",
                                "incomplete DM vector",
                                None,
                            ))
                        }
                    }
                };
                let mut base = 0;
                for &(start, size, items) in &pending[..count] {
                    if let Some(range) = items[0].range {
                        fetched.push((
                            range,
                            start.into(),
                            bytes[base..base + usize::from(size)].to_vec(),
                        ));
                    }
                    for r in items {
                        self.consume(
                            data,
                            r,
                            u64::from(start),
                            &bytes[base..base + usize::from(size)],
                        );
                    }
                    base += usize::from(size);
                }
                pending = &pending[count..];
            }
        }
        if self.prefetched.is_some()
            || self.compiling
            || trace.is_some_and(|mut records| records.next().is_some())
        {
            return Err(invalid_trace());
        }
        if self.indirect {
            data["pointer_reads"] =
                json!({"bytes":self.used,"requests":self.reads,"limit":self.limits.limit});
        }
        if segments > 0 || native > 0 {
            data["dm_readv"] = json!({"native_batches":native,"spans":segments,"gprs":gprs});
        }
        Ok(self.compiled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{IpcRequest, IpcResponse};
    use probex_runtime::RuntimeClient;
    use probex_symbols::Scalar;

    fn at(address: u64, scalar: Scalar) -> Location {
        Location {
            address,
            scalar,
            bit_width: None,
            bit_offset: None,
        }
    }
    fn path<'a>(name: &'a str, hops: &'a [Location]) -> Path<'a> {
        Path {
            frame: 0,
            group: "locals",
            name,
            hops,
        }
    }

    #[test]
    fn range_configuration_and_read_span_are_checked() {
        for args in [
            json!({"pointer_ranges":[{"address":"0xfffffffc","length":5}]}),
            json!({"pointer_ranges":[{"address":4,"length":0}]}),
            json!({"pointer_ranges":[{"address":4,"length":65537}]}),
            json!({"pointer_ranges":vec![json!({"address":4,"length":8});5]}),
            json!({"pointer_bytes":1025}),
            json!({"pointer_bytes":0}),
        ] {
            assert!(Limits::parse(&args).is_err(), "{args}");
        }
        let ranges =
            Limits::parse(&json!({"pointer_ranges":[{"address":"0x1001","length":10}]})).unwrap();
        let byte = at(0, Scalar::U8);
        assert!(ranges.check(0x1004, byte).is_ok());
        for ptr in [0, 0x1001, 0x1008, u64::MAX] {
            assert!(ranges.check(ptr, byte).is_err());
        }
        assert!(ranges.check(0x1000, at(4, Scalar::U32)).is_err());
        assert!(ranges.check(u64::MAX, at(0x1005, Scalar::U32)).is_err());
    }

    #[test]
    fn blocked_addresses_never_reach_transport() {
        let mut client =
            RuntimeClient::with_responder(|request, _| panic!("unexpected read: {request:?}"));
        let word = [at(0, Scalar::U32)];
        for (ptr, args, code) in [
            (0, json!({}), "null_pointer"),
            (0x1000, json!({}), "pointer_range_required"),
            (
                0x1000,
                json!({"pointer_ranges":[{"address":4096,"length":3}]}),
                "pointer_out_of_range",
            ),
            (
                0x1000,
                json!({"pointer_ranges":[{"address":4096,"length":4}],"pointer_bytes":3}),
                "pointer_budget_exceeded",
            ),
        ] {
            let mut data = json!({});
            let mut batch = Batch::new(Limits::parse(&args).unwrap());
            batch.follow(&mut data, path("*p", &word), ptr);
            batch.collect(&mut client, SessionId(1), &mut data).unwrap();
            assert_eq!(data["locals"]["*p"]["error"]["code"], code);
            assert_eq!(data["pointer_reads"]["requests"], 0);
        }
    }

    #[test]
    fn disjoint_roots_and_gprs_share_one_request_and_reject_short_replies() {
        for short in [true, false] {
            let mut client = RuntimeClient::with_responder(move |request, _| match request {
                IpcRequest::ReadDmVector { mask, spans, .. } => {
                    assert_eq!(*mask, (1 << 8) | (1 << 12));
                    assert_eq!(spans, &[(0x1000, 4), (0x1010, 4)]);
                    IpcResponse::DmVector {
                        native: true,
                        registers: vec![8, 12],
                        data: vec![5, 0, 0, 0, 9, 0, 0, 0][..if short { 7 } else { 8 }].to_vec(),
                    }
                }
                _ => panic!("unexpected request: {request:?}"),
            });
            let mut batch = Batch::new(Limits::parse(&json!({})).unwrap());
            batch.root(path("b", &[]), at(0x1010, Scalar::U32));
            batch.root(path("a", &[]), at(0x1000, Scalar::U32));
            batch.register(path("arg", &[]), 12, Scalar::U32);
            batch.register(path("fp", &[]), 8, Scalar::U32);
            let mut data = json!({});
            let result = batch.collect(&mut client, SessionId(1), &mut data);
            if short {
                assert!(result.is_err());
                assert_eq!(data, json!({}));
            } else {
                result.unwrap();
                for (name, value) in [("a", 5.0), ("b", 9.0), ("arg", 12.0), ("fp", 8.0)] {
                    assert_eq!(data["locals"][name]["value"], value);
                }
                assert_eq!(data["dm_readv"]["native_batches"], 1);
            }
        }
    }

    #[test]
    fn walk_checks_literal_and_register_paths_without_resubmitting() {
        for fault in 0..4 {
            let mut client = RuntimeClient::with_responder(move |request, _| match request {
                IpcRequest::ReadDmWalk { plan, .. } => {
                    assert_eq!(plan.mask, 1 << 12);
                    assert_eq!(plan.paths[0].root, DmRoot::Literal(4096));
                    assert_eq!(plan.paths[1].root, DmRoot::Offset(0));
                    let mut records =
                        vec![(0, 4096, vec![4, 16, 0, 0]), (0, 4100, vec![42, 0, 0, 0])];
                    match fault {
                        1 => {
                            records.pop();
                        }
                        2 => records.reverse(),
                        3 => records.push((0, 4100, vec![0; 4])),
                        _ => {}
                    }
                    IpcResponse::DmWalk {
                        result: DmWalkResult {
                            registers: vec![4096],
                            data: vec![],
                            records,
                        },
                    }
                }
                _ => panic!("unexpected target read {request:?}"),
            });
            let hops = [at(0, Scalar::U32); 2];
            let mut batch = Batch::with_dm(
                Limits::parse(
                    &json!({"pointer_ranges":[{"address":4096,"length":8}],"pointer_bytes":8}),
                )
                .unwrap(),
                true,
            );
            let mut data = json!({});
            batch.follow(&mut data, path("lit", &hops), 4096);
            batch.register(path("reg", &hops), 12, Scalar::U32);
            let result = batch.collect(&mut client, SessionId(1), &mut data);
            if fault == 0 {
                result.unwrap();
                assert_eq!(data["locals"]["lit"]["value"], 42.0);
                assert_eq!(data["locals"]["reg"]["value"], 42.0);
                assert_eq!(data["dm_walk"], json!({"paths":2,"records":2}));
            } else {
                assert!(result.is_err());
            }
        }
    }

    #[test]
    fn cyclic_pointer_reuses_only_already_checked_words_within_one_capture() {
        let mut client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::ReadDmVector { spans, mask: 0, .. } if spans == &[(4096, 4)] => {
                IpcResponse::DmVector {
                    native: true,
                    registers: vec![],
                    data: 4096u32.to_le_bytes().to_vec(),
                }
            }
            _ => panic!("unexpected request: {request:?}"),
        });
        let hops = [at(0, Scalar::U32); 3];
        for _ in 0..2 {
            let mut batch = Batch::new(
                Limits::parse(
                    &json!({"pointer_ranges":[{"address":4096,"length":4}],"pointer_bytes":4}),
                )
                .unwrap(),
            );
            let mut data = json!({});
            batch.follow(&mut data, path("cycle", &hops), 4096);
            batch.collect(&mut client, SessionId(1), &mut data).unwrap();
            assert_eq!(data["locals"]["cycle"]["value"], 4096.0);
            assert_eq!(
                data["pointer_reads"],
                json!({"requests":1,"bytes":4,"limit":4})
            );
        }
    }

    #[test]
    fn shared_hops_coalesce_and_later_hops_must_pass_the_same_limits() {
        let mut client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::ReadDmVector { mask: 0, spans, .. } if spans == &[(0x1000, 8)] => {
                IpcResponse::DmVector {
                    native: true,
                    registers: vec![],
                    data: vec![0x08, 0x10, 0, 0, 0x04, 0x20, 0, 0],
                }
            }
            _ => panic!("unexpected read: {request:?}"),
        });
        let mut batch = Batch::new(
            Limits::parse(
                &json!({"pointer_ranges":[{"address":4096,"length":16}],"pointer_bytes":8}),
            )
            .unwrap(),
        );
        let w = at(0, Scalar::U32);
        let next = [w, w];
        let alias = [w];
        let escape = [at(4, Scalar::U32), w];
        let mut data = json!({});
        batch.follow(&mut data, path("p->next->a", &next), 0x1000);
        batch.follow(&mut data, path("p->next", &alias), 0x1000);
        batch.follow(&mut data, path("p->other->b", &escape), 0x1000);
        batch.collect(&mut client, SessionId(1), &mut data).unwrap();
        assert_eq!(
            data["pointer_reads"],
            json!({"bytes":8,"requests":1,"limit":8})
        );
        assert_eq!(data["locals"]["p->next"]["value"], 4104.0);
        assert_eq!(
            data["locals"]["p->next->a"]["error"]["code"],
            "pointer_budget_exceeded"
        );
        assert_eq!(
            data["locals"]["p->other->b"]["error"]["code"],
            "pointer_out_of_range"
        );
    }
}
