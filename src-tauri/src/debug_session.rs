// SPDX-License-Identifier: BSD-3-Clause
//! Workbench state belongs to the USB handle. Only firmware-confirmed
//! comparators enter the bank. The WebView never owns restore fingerprints.
use super::*;
use crate::debug_eval::Context;
use crate::debug_image::Image;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    id: String,
    address: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    extra_addresses: Vec<u32>,
    enabled: bool,
    #[serde(default)]
    pub(super) hit_count: u32,
    condition: Option<String>,
    hit_condition: Option<String>,
    log_message: Option<String>,
    access: Option<String>,
    size: Option<u8>,
    #[serde(default)]
    temporary: bool,
    #[serde(flatten)]
    display: BTreeMap<String, Value>,
}
impl Point {
    pub(super) fn temporary_spec(address: u32, write_size: Option<u8>) -> Result<[u8; 14], String> {
        Self {
            address,
            access: write_size.map(|_| "write".into()),
            size: write_size,
            ..Self::default()
        }
        .spec()
    }
    fn slots(&self) -> impl Iterator<Item = (String, u32)> + '_ {
        std::iter::once((self.id.clone(), self.address)).chain(
            self.extra_addresses
                .iter()
                .map(|&pc| (format!("{}@{pc:08x}", self.id), pc)),
        )
    }
    fn add_specs(&self, desired: &mut BTreeMap<String, [u8; 14]>) -> Result<(), String> {
        if !self.extra_addresses.is_empty()
            && (self.access.is_some() || self.temporary || self.extra_addresses.len() >= 32)
        {
            return Err("Invalid multi-location breakpoint".into());
        }
        for (id, pc) in self.slots() {
            let mut spec = self.spec()?;
            if self.access.is_none() {
                if pc & 1 != 0
                    || desired
                        .values()
                        .any(|s| s[0] == 4 && s[10..] == pc.to_le_bytes())
                {
                    return Err("断点地址重叠或未对齐".into());
                }
                spec[10..].copy_from_slice(&pc.to_le_bytes());
            }
            if desired.insert(id, spec).is_some() {
                return Err("Duplicate breakpoint slot".into());
            }
        }
        Ok(())
    }
    fn spec(&self) -> Result<[u8; 14], String> {
        let mut args = [0; 14];
        let mut addr = self.address;
        let kind = match self.access.as_deref() {
            None if self.size.is_none() && addr & 1 == 0 => 4,
            Some("read") => 1,
            Some("write") => 2,
            Some("rw") => 3,
            _ => return Err("Invalid hardware point".into()),
        };
        args[..4].copy_from_slice(&[kind, 1, 0, 1]);
        if kind != 4 {
            let size = self.size.ok_or("Missing watchpoint size")? as u32;
            if !matches!(size, 1 | 2 | 4) || !addr.is_multiple_of(size) {
                return Err("Watchpoint alignment".into());
            }
            if size > 1 {
                args[8] = 1;
                addr |= size / 2 - 1;
            }
        }
        args[10..].copy_from_slice(&addr.to_le_bytes());
        Ok(args)
    }
    pub(super) fn requires_eval(&self) -> bool {
        [&self.condition, &self.hit_condition, &self.log_message]
            .iter()
            .any(|s| s.as_ref().is_some_and(|s| !s.trim().is_empty()))
    }
    pub(super) fn decide(&self, ctx: &Context) -> Result<(bool, Option<String>), String> {
        let cond = self.condition.as_deref().unwrap_or("").trim();
        if !cond.is_empty() && !ctx.test(cond)? {
            return Ok((false, None));
        }
        let gate = self.hit_condition.as_deref().unwrap_or("").trim();
        if !gate.is_empty() {
            let gate = gate
                .trim_start_matches('$')
                .strip_prefix("hit")
                .unwrap_or(gate)
                .trim();
            let expr = if gate.bytes().all(|c| c.is_ascii_digit()) {
                format!("$hit >= {gate}")
            } else if gate.starts_with('%') && !gate.contains("==") {
                format!("$hit {gate} == 0")
            } else {
                format!("$hit {gate}")
            };
            if !ctx.test(&expr)? {
                return Ok((false, None));
            }
        }
        if let Some(text) = self.log_message.as_deref().filter(|t| !t.trim().is_empty()) {
            return Ok((false, Some(ctx.log(text)?)));
        }
        Ok((true, None))
    }
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Watch {
    #[serde(default, rename = "haltOnly")]
    halt_only: bool,
    #[serde(default)]
    id: Option<String>,
    address: u32,
    #[serde(rename = "type")]
    ty: String,
    #[serde(rename = "typeName")]
    type_name: Option<String>,
}
// CPU addresses are what DWARF and the UI use. Translate only for SBA.
#[derive(Clone, Deserialize)]
struct RamRegion {
    #[serde(deserialize_with = "hex_address")]
    start: u32,
    #[serde(deserialize_with = "hex_address")]
    end: u32,
    #[serde(default, deserialize_with = "bus_addresses")]
    bus: Vec<u32>,
    #[serde(default)]
    uncached: bool,
}

fn hex_address<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    u32::from_str_radix(<&str>::deserialize(d)?, 16).map_err(serde::de::Error::custom)
}

fn bus_addresses<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<u32>, D::Error> {
    Vec::<&str>::deserialize(d)?
        .into_iter()
        .map(|s| u32::from_str_radix(s, 16).map_err(serde::de::Error::custom))
        .collect()
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct XpiBank {
    flash_base: u32,
    length: u32,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    base_part: Option<String>,
    ram: Vec<RamRegion>,
    #[serde(default)]
    xpi_banks: Vec<XpiBank>,
}

fn device_map(chip: &str) -> Option<&'static Device> {
    type Maps = std::collections::HashMap<String, Device>;
    static MAPS: std::sync::OnceLock<Maps> = std::sync::OnceLock::new();
    let maps = MAPS.get_or_init(|| {
        let parts: std::collections::HashMap<String, Device> =
            serde_json::from_str(include_str!("hpm-catalog.json"))
                .expect("invalid HPMicro catalog");
        let mut out = Maps::new();
        for (id, d) in parts {
            if let Some(base) = &d.base_part {
                out.entry(base.to_ascii_lowercase())
                    .or_insert_with(|| d.clone());
            }
            out.insert(id, d);
        }
        out
    });
    maps.get(chip)
}

fn ram_regions(chip: &str) -> Option<&'static [RamRegion]> {
    Some(&device_map(chip)?.ram)
}

// Only the halted PC's instruction fetch may also use XPI. Keep stack,
// variable, and watchpoint data checks restricted to the RAM policy.
pub(super) fn instruction_span(map: &str, hart: u32, base: u32, length: u32) -> bool {
    if base & 3 != 0 || !matches!(length, 4 | 8) {
        return false;
    }
    cpu_span(map, hart, base, length)
        || device_map(map).is_some_and(|device| {
            device.xpi_banks.iter().any(|bank| {
                base.checked_sub(bank.flash_base)
                    .and_then(|offset| offset.checked_add(length))
                    .is_some_and(|end| end <= bank.length)
            })
        })
}

#[test]
fn xpi_instruction_window_does_not_grant_ram_access() {
    let map = "hpm5151";
    assert!(instruction_span(map, 0, 0x8000_9a4c, 8));
    assert!(!cpu_span(map, 0, 0x8000_9a4c, 8));
    assert!(!instruction_span(map, 0, 0x81ff_fffc, 8));
    assert!(!instruction_span(map, 0, 0xffff_fffc, 8));
    assert!(!instruction_span(map, 0, 0x8000_0002, 4));
    assert!(!instruction_span(map, 0, 0x8000_0000, 12));
    assert!(!instruction_span("unknown", 0, 0x8000_9a4c, 8));
}

pub(crate) fn gdb_ram_ranges(chip: &str) -> impl Iterator<Item = (u32, u32)> {
    ram_regions(chip)
        .into_iter()
        .flatten()
        .map(|r| (r.start, r.end - r.start))
}

pub(crate) fn known_map(id: &str) -> bool {
    ram_regions(id).is_some()
}

pub(super) fn expression_base(map: &str, hart: u32, addr: u32) -> Option<u32> {
    let region = ram_regions(map)?
        .iter()
        .find(|r| addr >= r.start && addr < r.end)?;
    let base = (addr & !3).min(region.end.checked_sub(8)?);
    cpu_span(map, hart, base, 8).then_some(base)
}

// DM_READV uses halted CPU addresses, never SBA aliases.
pub(super) fn cpu_span(map: &str, hart: u32, base: u32, length: u32) -> bool {
    base & 3 == 0
        && length != 0
        && length & 3 == 0
        && ram_policy(map, hart as usize, base, length).is_some()
}

fn ram_policy(chip: &str, hart: usize, base: u32, len: u32) -> Option<(u32, bool)> {
    let end = base.checked_add(len)?;
    let r = ram_regions(chip)?
        .iter()
        .find(|r| base >= r.start && end <= r.end)?;
    let bus = if r.bus.is_empty() {
        base
    } else {
        r.bus.get(hart)?.checked_add(base - r.start)?
    };
    Some((bus, r.uncached))
}

// Managed sessions own the hart-zero comparator bank only.
pub(super) fn live_bus(map: &str, base: u32, len: u8) -> Option<u32> {
    if base & 3 != 0 || len & 3 != 0 || !(4..=64).contains(&len) {
        return None;
    }
    ram_policy(map, 0, base, len.into()).map(|p| p.0)
}

impl Watch {
    fn width(&self) -> usize {
        match self.ty.as_str() {
            "u8" | "i8" => 1,
            "u16" | "i16" => 2,
            "f64" => 8,
            _ => 4,
        }
    }

    fn span(&self, map: &str, image: Option<&Image>) -> Option<(u32, u8)> {
        let width = self.width();
        if width == 4 && self.address & 3 != 0 {
            return None;
        }
        let size = self
            .type_name
            .as_ref()
            .and_then(|ty| image?.types.get(ty))
            .filter(|t| t["fields"].is_array())
            .and_then(|t| t["byteSize"].as_u64())
            .unwrap_or(width as u64)
            .clamp(width as u64, 64);
        let base = self.address & !3;
        let len = ((size + u64::from(self.address - base) + 3) & !3) as u8;
        live_bus(map, base, len).map(|_| (base, len))
    }
    fn decode(&self, data: &[u8], image: Option<&Image>) -> Value {
        let mut word = [0u8; 8];
        word[..self.width()].copy_from_slice(&data[..self.width()]);
        let wide = u64::from_le_bytes(word);
        let raw = wide as u32;
        let number = match self.ty.as_str() {
            "i8" => json!(raw as i8),
            "i16" => json!(raw as i16),
            "i32" => json!(raw as i32),
            "f32" => json!(f32::from_bits(raw)),
            "f64" => json!(f64::from_bits(wide)),
            _ => json!(raw),
        };
        let mut result =
            json!({"id":self.id,"address":self.address,"type":self.ty,"value":number,"bits":raw});
        if self.ty == "f64" {
            result["bitsHigh"] = json!(wide >> 32);
        }
        if let (Some(image), Some(name)) = (image, &self.type_name) {
            if let Some(ty) = image.types.get(name).filter(|t| t["fields"].is_array()) {
                let mut walk = FieldWalk {
                    image,
                    data,
                    address: self.address,
                    budget: 128,
                    out: vec![],
                };
                walk.fields(ty, 0, "", 0);
                result["children"] = Value::Array(walk.out);
            }
        }
        result
    }
}

struct FieldWalk<'a> {
    image: &'a Image,
    data: &'a [u8],
    address: u32,
    budget: usize,
    out: Vec<Value>,
}

impl FieldWalk<'_> {
    // Flatten nested members within the already captured span. Follow no
    // pointers and bound work even for cyclic or overlapping type records.
    fn fields(&mut self, ty: &Value, base: usize, prefix: &str, depth: usize) {
        let image = self.image;
        let data = self.data;
        let Some(fields) = ty["fields"].as_array() else {
            return;
        };
        for f in fields.iter().take(64) {
            if self.out.len() >= 64 || self.budget == 0 {
                break;
            }
            self.budget -= 1;
            let Some(offset) = f["offset"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .and_then(|n| base.checked_add(n))
                .filter(|&n| n < data.len())
            else {
                continue;
            };
            let Some(key) = f["name"].as_str() else {
                continue;
            };
            let name = format!("{prefix}{key}");
            let kind = f["kind"].as_str().unwrap_or("unknown");
            if matches!(kind, "struct" | "union") {
                if depth < 3 {
                    if let Some(child) = f["typeName"].as_str().and_then(|n| image.types.get(n)) {
                        self.fields(child, offset, &format!("{name}."), depth + 1);
                    }
                }
                continue;
            }
            let Some(size @ (1 | 2 | 4 | 8)) = f["byteSize"].as_u64() else {
                continue;
            };
            if kind == "array" || (size == 8 && kind != "float") || (kind == "float" && size < 4) {
                continue;
            }
            let Some(bytes) = data[offset..].get(..size as usize) else {
                continue;
            };
            if size == 8 {
                let value = f64::from_le_bytes(bytes.try_into().unwrap());
                self.out.push(json!({"name":name,"address":self.address+offset as u32,"offset":offset,
                    "typeName":f["typeName"],"kind":kind,"byteSize":size,"bits":value.to_bits() as u32,
                    "bitsHigh":value.to_bits() >> 32,"rawValue":value,"valueText":value.to_string()}));
                continue;
            }
            let mut word = [0; 4];
            word[..bytes.len()].copy_from_slice(bytes);
            let n = u32::from_le_bytes(word);
            let val = match kind {
                "float" => json!(f32::from_bits(n)),
                "int" => json!(((n << (32 - size * 8)) as i32) >> (32 - size * 8)),
                _ => json!(n),
            };
            let text = match kind {
                "pointer" => format!("0x{n:08x}"),
                "float" => f32::from_bits(n).to_string(),
                _ => val.to_string(),
            };
            self.out.push(json!({"name":name,"address":self.address+offset as u32,"offset":offset,
                "typeName":f["typeName"],"kind":kind,"byteSize":size,"bits":n,"rawValue":val,"valueText":text}));
        }
    }
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    // Guard the passive-to-managed transition under the USB lock.
    attach_revision: Option<u64>,
    #[serde(default)]
    memory: String,
    points: Vec<Point>,
    watches: Vec<Watch>,
    payload: usize,
    #[serde(default)]
    live: bool,
    #[serde(default)]
    reset_hits: bool,
    #[serde(default)]
    release: bool,
}
struct Installed {
    spec: [u8; 14],
    remove: Vec<u8>,
}
#[derive(Default)]
pub(super) struct Session {
    pub memory: String,
    pub enabled: bool,
    pub live: bool,
    samples: std::collections::VecDeque<Vec<Value>>,
    sequence: u64,
    failures: u64,
    epoch: u64,
    operation: u32,
    points: Vec<Point>,
    bank: BTreeMap<String, Installed>,
    watches: Vec<Watch>,
    payload: usize,
}
impl Session {
    pub fn restart_live(&mut self) {
        self.samples.clear();
        self.failures = 0;
    }

    pub fn record_live(&mut self, values: Option<Vec<Value>>) {
        let Some(values) = values else {
            self.failures += 1;
            return;
        };
        if self.samples.len() == 8 {
            self.samples.pop_front();
        }
        self.sequence += 1;
        self.samples.push_back(values);
    }

    pub fn reserve(&mut self, n: u32) -> Result<u32, String> {
        let start = self.operation + 1;
        self.operation = self
            .operation
            .checked_add(n)
            .filter(|v| *v < 0x40000000)
            .ok_or("Trigger tokens exhausted")?;
        Ok(0x40000000 + start)
    }
    pub fn view(&self) -> Value {
        json!({"generation":self.epoch,"points":self.points,"watches":self.watches,"armed":self.bank.keys().collect::<Vec<_>>()})
    }
    // The hot path carries counters, not another copy of project metadata,
    // conditions, templates and ARM/DWARF display names.
    pub fn snapshot(&self) -> Value {
        let hits: Vec<_> = self
            .points
            .iter()
            .filter(|p| p.access.is_none())
            .map(|p| (&p.id, p.hit_count))
            .collect();
        json!({"generation":self.epoch,"hits":hits})
    }
    pub fn spans(&self, image: Option<&Image>) -> Vec<(u32, u8)> {
        self.plan_spans(image, false)
    }

    pub fn plan_spans(&self, image: Option<&Image>, live: bool) -> Vec<(u32, u8)> {
        // Budget aligned physical spans, not logical Watch rows. A field and its
        // enclosing aggregate share the same bytes regardless of insertion order.
        // Unknown cacheability is halt-only. A selected field also blocks
        // reads through a containing aggregate or a same-word alias.
        let mut blocked = Vec::new();
        if live {
            for w in &self.watches {
                if let Some((base, len)) = w.span(&self.memory, image) {
                    let uncached =
                        ram_policy(&self.memory, 0, base, len.into()).is_some_and(|p| p.1);
                    let declared = image.is_some_and(|img| {
                        img.noncacheable
                            .iter()
                            .any(|&(start, end)| start <= base && base + u32::from(len) <= end)
                    });
                    if w.halt_only || (!uncached && !declared) {
                        if let Some(bus) = live_bus(&self.memory, base, len) {
                            blocked.push((bus, bus + u32::from(len)));
                        }
                    }
                }
            }
        }
        let mut spans: Vec<(u32, u8)> = Vec::new();
        let mut used = if live { 0 } else { 256 };
        for w in &self.watches {
            let Some((base, len)) = w.span(&self.memory, image) else {
                continue;
            };
            let end = base + u32::from(len);
            if live {
                let Some(bus) = live_bus(&self.memory, base, len) else {
                    continue;
                };
                if blocked
                    .iter()
                    .any(|&(a, b)| bus < b && a < bus + u32::from(len))
                {
                    continue;
                }
            }
            let mut start = base;
            let mut limit = end;

            for &(a, n) in &spans {
                let b = a + u32::from(n);
                if a <= limit
                    && b >= start
                    && limit.max(b) - start.min(a) <= 64
                    && live_bus(
                        &self.memory,
                        start.min(a),
                        (limit.max(b) - start.min(a)) as u8,
                    )
                    .is_some()
                {
                    start = start.min(a);
                    limit = limit.max(b);
                }
            }
            let covered = |&(a, n): &(u32, u8)| a >= start && a + u32::from(n) <= limit;
            let count = spans.iter().filter(|s| covered(s)).count();
            let saved: usize = spans
                .iter()
                .filter(|s| covered(s))
                .map(|s| s.1 as usize)
                .sum();
            let len = (limit - start) as u8;
            if spans.len() - count >= 10 || used - saved + len as usize > self.payload {
                continue;
            }
            used = used - saved + len as usize;
            spans.retain(|s| !covered(s));
            spans.push((start, len));
        }
        spans
    }
    pub fn values(
        &self,
        spans: &[(u32, u8)],
        mut data: &[u8],
        image: Option<&Image>,
    ) -> Vec<Value> {
        let mut captured = Vec::with_capacity(spans.len());
        for &(addr, size) in spans {
            if data.len() < size as usize {
                break;
            }
            let (bytes, rest) = data.split_at(size as usize);
            data = rest;
            captured.push((addr, bytes));
        }
        self.watches
            .iter()
            .filter_map(|w| {
                let (base, len) = w.span(&self.memory, image)?;
                captured.iter().find_map(|&(start, bytes)| {
                    let offset = base.checked_sub(start)? as usize;
                    let span = bytes.get(offset..offset + len as usize)?;
                    Some(w.decode(&span[(w.address - base) as usize..], image))
                })
            })
            .collect()
    }
    pub(super) fn armed_spec(&self, spec: &[u8]) -> bool {
        self.bank.values().any(|p| p.spec == spec)
    }
    pub(super) fn cursor_address(&self) -> Option<u32> {
        self.points
            .iter()
            .find(|p| {
                p.enabled && p.temporary && p.access.is_none() && self.bank.contains_key(&p.id)
            })
            .map(|p| p.address)
    }
    pub(super) fn execute_only(&self) -> bool {
        self.bank.values().all(|p| p.spec[0] == 4)
    }
    pub(super) fn cursor_armed(&self) -> bool {
        self.enabled
            && self.points.iter().any(|p| {
                p.enabled && p.temporary && p.access.is_none() && self.bank.contains_key(&p.id)
            })
    }

    pub(super) fn has_armed_points(&self) -> bool {
        !self.bank.is_empty()
    }

    pub(super) fn unarmed(&self) -> bool {
        self.enabled && self.bank.is_empty()
    }

    pub fn past(&self) -> Vec<(u32, u8, [u8; 12])> {
        self.points
            .iter()
            .filter(|p| p.enabled && p.access.is_none())
            .flat_map(Point::slots)
            .filter_map(|(id, address)| {
                let slot = self.bank.get(&id)?;
                Some((address, slot.remove[0], slot.remove[14..].try_into().ok()?))
            })
            .collect()
    }
    pub fn hit(&mut self, pc: u32) -> Option<(Point, u8, [u8; 12])> {
        // A data trigger shares the same stop cause. Never auto-resume it.
        if self.bank.values().any(|p| p.spec[0] != 4) {
            return None;
        }
        let p = self.points.iter_mut().find(|p| {
            p.enabled && (p.address == pc || p.extra_addresses.contains(&pc)) && p.access.is_none()
        })?;
        let key = if p.address == pc {
            p.id.clone()
        } else {
            format!("{}@{pc:08x}", p.id)
        };
        let slot = self.bank.get(&key)?;
        p.hit_count = p.hit_count.saturating_add(1);
        let mut hit = p.clone();
        hit.address = pc;
        Some((hit, slot.remove[0], slot.remove[14..].try_into().ok()?))
    }
}
async fn reconcile(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    desired: &BTreeMap<String, [u8; 14]>,
) -> Result<(), String> {
    let stale: Vec<_> = h
        .workbench
        .bank
        .iter()
        .filter(|(key, p)| desired.get(*key) != Some(&p.spec))
        .map(|(k, p)| (k.clone(), p.remove.clone()))
        .collect();
    for (key, args) in stale {
        let id = h.workbench.reserve(1)?;
        executor::trigger(state, h, 2, id, &args, &mut vec![]).await?;
        h.workbench.bank.remove(&key);
    }
    for (key, spec) in desired {
        if h.workbench.bank.contains_key(key) {
            continue;
        }
        let id = h.workbench.reserve(1)?;
        let receipt = executor::trigger(state, h, 1, id, spec, &mut vec![]).await?;
        let remove = executor::removal_args(&receipt)?;
        h.workbench.bank.insert(
            key.clone(),
            Installed {
                spec: *spec,
                remove,
            },
        );
    }
    Ok(())
}
// A run-to-cursor point expires on any confirmed stop, even when the
// WebView has not yet received the command result.
pub(super) async fn retire_temporary(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
) -> Result<(), String> {
    if !h.workbench.points.iter().any(|p| p.temporary) {
        return Ok(());
    }
    let mut desired = BTreeMap::new();
    for p in h
        .workbench
        .points
        .iter()
        .filter(|p| p.enabled && !p.temporary)
    {
        p.add_specs(&mut desired)?;
    }
    reconcile(state, h, &desired).await?;
    h.workbench.points.retain(|p| !p.temporary);
    Ok(())
}
pub(super) async fn clear(state: &ProbeXUsbState, h: &mut ActiveUsbHandle) -> Result<(), String> {
    reconcile(state, h, &BTreeMap::new()).await?;
    h.workbench = Session {
        operation: h.workbench.operation,
        epoch: h.workbench.epoch,
        ..Default::default()
    };
    Ok(())
}
// Reading an already captured batch must never queue behind a debug operation.
#[tauri::command]
pub async fn probex_live_watch(
    session_id: u32,
    generation: u64,
    state: State<'_, ProbeXUsbState>,
) -> Result<Option<Value>, String> {
    let Ok(mut guard) = state.active.try_lock() else {
        return Ok(None);
    };
    state.order()?.verify(session_id)?;
    let h = guard.as_mut().ok_or("USB closed")?;
    let s = &mut h.workbench;
    if !s.live || generation != s.epoch || s.samples.is_empty() && s.failures == 0 {
        return Ok(None);
    }
    let samples = std::mem::take(&mut s.samples);
    let (sequence, failures) = (s.sequence, std::mem::take(&mut s.failures));
    drop(guard);
    Ok(Some(
        json!({"sequence":sequence, "failures":failures, "frames":samples}),
    ))
}

fn check_passive_attach(
    config: &Config,
    engine: &DebugEngine,
    workbench: &Session,
    tracing: bool,
) -> Result<(), String> {
    if let Some(revision) = config.attach_revision {
        if !engine.hart_zero_halted()
            || engine.revision != revision
            || engine.programming
            || tracing
            || workbench.enabled
            || !workbench.bank.is_empty()
            || !config.points.is_empty()
            || config.release
        {
            return Err("Passive session changed or comparator bank busy".into());
        }
    }
    Ok(())
}

#[test]
fn passive_attach_requires_an_unchanged_idle_stop() {
    let mut config: Config = serde_json::from_value(serde_json::json!({
        "points": [], "watches": [], "payload": 128, "attachRevision": 7
    }))
    .unwrap();
    let mut engine = DebugEngine::default();
    let mut bank = Session::default();
    engine.revision = 7;
    assert!(check_passive_attach(&config, &engine, &bank, false).is_err());
    engine.target = crate::debug_engine::Target::Halted;
    check_passive_attach(&config, &engine, &bank, false).unwrap();
    assert!(check_passive_attach(&config, &engine, &bank, true).is_err());
    engine.programming = true;
    assert!(check_passive_attach(&config, &engine, &bank, false).is_err());
    engine.programming = false;
    bank.enabled = true;
    assert!(check_passive_attach(&config, &engine, &bank, false).is_err());
    bank.enabled = false;
    config.release = true;
    assert!(check_passive_attach(&config, &engine, &bank, false).is_err());
    config.release = false;
    engine.revision += 1;
    assert!(check_passive_attach(&config, &engine, &bank, false).is_err());
    config.attach_revision = None;
    check_passive_attach(&config, &engine, &bank, false).unwrap();
}

#[tauri::command]
pub async fn probex_session_update(
    session_id: u32,
    mut config: Config,
    state: State<'_, ProbeXUsbState>,
) -> Result<Value, String> {
    let mut guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    let h = guard.as_mut().ok_or("USB closed")?;
    if h.engine.gdb_active() || h.engine.temporary {
        return Err("Debug session busy".into());
    }
    check_passive_attach(&config, &h.engine, &h.workbench, h.trace.is_some())?;
    if config.release {
        clear(&state, h).await?;
        return Ok(h.workbench.view());
    }
    if h.engine.selected_hart() != 0
        || ram_regions(&config.memory).is_none()
        || (h.workbench.enabled && h.workbench.memory != config.memory)
    {
        return Err("Invalid or changed native session memory map".into());
    }
    let mut desired = BTreeMap::new();
    let mut ids = std::collections::HashSet::new();
    for p in &mut config.points {
        if !ids.insert(p.id.clone())
            || p.id.is_empty()
            || [
                p.condition.as_ref(),
                p.log_message.as_ref(),
                p.hit_condition.as_ref(),
            ]
            .into_iter()
            .flatten()
            .any(|s| s.len() > 1024)
        {
            return Err("Invalid breakpoint".into());
        }
        if p.enabled {
            p.add_specs(&mut desired)?;
        }
        if config.reset_hits {
            p.hit_count = 0
        } else if let Some(old) = h.workbench.points.iter().find(|v| v.id == p.id) {
            p.hit_count = old.hit_count
        } else {
            p.hit_count = 0;
        }
    }
    if desired.len() > 32 {
        return Err("硬件断点和观察点合计超过 32 个地址".into());
    }
    let previous = h
        .workbench
        .bank
        .iter()
        .map(|(id, slot)| (id.clone(), slot.spec))
        .collect();
    if desired != previous {
        if h.engine.programming || h.trace.is_some() {
            return Err("Comparator bank busy".into());
        }
        if let Err(e) = reconcile(&state, h, &desired).await {
            if let Err(restore) = reconcile(&state, h, &previous).await {
                h.engine.invalidate();
                return Err(format!(
                    "{e}, restore failed: {restore}, reconnect required"
                ));
            }
            return Err(format!(
                "无法应用 {} 个硬件断点或观察点，已回滚。请检查地址和比较器数量：{e}",
                desired.len()
            ));
        }
    }
    // Wake an old passive monitor at its next lock acquisition. It must
    // never publish data captured with a different watch layout.
    if !h.engine.hart_zero_halted() {
        h.engine.interrupt();
    }
    h.workbench.memory = config.memory;
    h.workbench.enabled = true;
    h.workbench.live = config.live;
    h.workbench.restart_live();
    h.workbench.points = config.points;
    h.workbench.watches = config.watches;
    h.workbench.payload = config.payload.min(1024);
    h.workbench.epoch += 1;
    Ok(h.workbench.view())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn temporary_points_use_the_same_width_and_alignment_as_user_points() {
        for size in [1, 2, 4] {
            let spec = Point::temporary_spec(0x200000, Some(size)).unwrap();
            assert_eq!(spec[0], 2);
            assert_eq!(spec[8], u8::from(size > 1));
            assert_eq!(spec[10], u8::from(size == 4));
        }
        assert_eq!(Point::temporary_spec(0x1002, None).unwrap()[0], 4);
        assert!(Point::temporary_spec(0x200002, Some(4)).is_err());
        assert!(Point::temporary_spec(0x200000, Some(8)).is_err());
    }

    #[test]
    fn native_session_map_bounds_live_reads_and_expression_fallbacks() {
        assert_eq!(live_bus("hpm6750", 0x80000, 4), Some(0x1040000));
        assert_eq!(live_bus("hpm5151", 0x80000, 4), None);
        assert_eq!(live_bus("hpm5361", 0x80000, 4), Some(0x80000));
        assert_eq!(live_bus("hpm5361", 0xf0400000, 4), Some(0xf0400000));
        assert_eq!(live_bus("hpm6880", 0xf0400000, 4), Some(0xf0400000));
        assert_eq!(live_bus("hpm6e80", 0x200000, 4), Some(0x200000));
        assert_eq!(expression_base("hpm6750", 0, 0xbffff), Some(0xbfff8));
        assert_eq!(expression_base("hpm6750", 1, 0xbffff), Some(0xbfff8));
        assert_eq!(expression_base("hpm6750", 0, 0xc0000), None);
        assert_eq!(expression_base("hpm6750", 0, 0x200000), None);
        // A hart without a declared bus alias cannot fall back to another hart's map.
        assert_eq!(expression_base("hpm6750", 2, 0xbffff), None);
        assert_eq!(expression_base("unknown", 0, 0x200000), None);
        assert_eq!(live_bus("", 0x200000, 4), None);
    }

    #[test]
    fn live_watch_bounded_backlog_drops_oldest_and_invalidates_on_restart() {
        let mut s = Session::default();
        for i in 0..12 {
            s.record_live(Some(vec![json!(i)]));
        }
        s.record_live(None);
        assert_eq!((s.samples.len(), s.sequence, s.failures), (8, 12, 1));
        assert_eq!(s.samples.front().unwrap()[0], 4);
        s.restart_live();
        assert!(s.samples.is_empty());
        assert_eq!(s.failures, 0);
    }

    #[test]
    fn shared_bank_rejects_misalignment_and_does_not_skip_ambiguous_stops() {
        let mut s = Session::default();
        assert!(!s.unarmed());
        s.enabled = true;
        assert!(s.unarmed());
        let mut p = Point {
            id: "bp".into(),
            address: 0x100,
            enabled: true,
            ..Default::default()
        };
        let mut w = Point {
            id: "wp".into(),
            address: 0x200000,
            enabled: true,
            access: Some("write".into()),
            size: Some(4),
            ..Default::default()
        };
        assert_eq!(&w.spec().unwrap()[8..], &[1, 0, 1, 0, 32, 0]);
        for x in [&p, &w] {
            s.bank.insert(
                x.id.clone(),
                Installed {
                    spec: x.spec().unwrap(),
                    remove: vec![0; 26],
                },
            );
            s.points.push(x.clone());
        }
        assert!(!s.unarmed());
        assert!(s.hit(0x100).is_none());
        assert!(!s.cursor_armed());
        s.points[1].temporary = true;
        assert!(!s.cursor_armed());
        s.points[0].temporary = true;
        assert!(s.cursor_armed());
        s.points[0].temporary = false;
        s.bank.remove("wp");
        assert!(!s.unarmed());
        assert_eq!(s.hit(0x100).unwrap().0.hit_count, 1);
        assert_eq!(s.hit(0x100).unwrap().0.hit_count, 2);
        s.points[0].extra_addresses = vec![0x104, 0x108];
        let mut specs = BTreeMap::new();
        s.points[0].add_specs(&mut specs).unwrap();
        assert_eq!(specs.len(), 3);
        for (id, spec) in specs {
            s.bank.insert(
                id,
                Installed {
                    spec,
                    remove: vec![0; 26],
                },
            );
        }
        assert_eq!(s.past().len(), 3);
        let hit = s.hit(0x108).unwrap().0;
        assert_eq!((hit.address, hit.hit_count), (0x108, 3));
        assert_eq!(s.points[0].address, 0x100);
        assert_eq!(s.hit(0x104).unwrap().0.hit_count, 4);
        p.address += 1;
        w.address += 2;
        assert!(p.spec().is_err() && w.spec().is_err());
        assert_eq!(s.reserve(2).unwrap() + 2, s.reserve(1).unwrap());
    }
    #[test]
    fn nested_members_use_only_captured_bytes() {
        let mut image = Image::default();
        image.types.insert(
            "Outer".into(),
            json!({"byteSize":12,"fields":[
                {"name":"sub","offset":4,"kind":"struct","typeName":"Inner"}
            ]}),
        );
        image.types.insert(
            "Inner".into(),
            json!({"fields":[
                {"name":"x","offset":0,"kind":"int","typeName":"int16_t","byteSize":2},
                {"name":"ptr","offset":4,"kind":"pointer","typeName":"void *","byteSize":4}
            ]}),
        );
        let watch = Watch {
            halt_only: false,
            id: None,
            address: 0x200000,
            ty: "f32".into(),
            type_name: Some("Outer".into()),
        };
        let data = [0, 0, 0xc0, 0x7f, 255, 255, 0, 0, 4, 0, 32, 0];
        let result = watch.decode(&data, Some(&image));
        assert_eq!(result["bits"], 0x7fc00000);
        let fields = &result["children"];
        assert_eq!(fields[0]["name"], "sub.x");
        assert_eq!(fields[0]["rawValue"], -1);
        assert_eq!(fields[1]["address"], 0x200008);
        assert_eq!(fields[1]["valueText"], "0x00200004");
        assert_eq!(
            watch.decode(&data[..11], Some(&image))["children"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn aliased_watches_share_aligned_spans_and_preserve_double_bits() {
        let mut s = Session {
            memory: "hpm5151".into(),
            payload: 268,
            ..Default::default()
        };
        for (idx, (offset, ty)) in [(1, "i8"), (2, "i16"), (0, "u32"), (0, "u8"), (4, "f64")]
            .into_iter()
            .enumerate()
        {
            s.watches.push(Watch {
                halt_only: false,
                id: Some(idx.to_string()),
                address: 0x200000 + offset,
                ty: ty.into(),
                type_name: None,
            });
        }
        let spans = s.spans(None);
        assert_eq!(spans, [(0x200000, 12)]);
        let mut bytes = vec![0x81, 0x80, 0xfe, 0xff];
        bytes.extend((1.0 + f64::EPSILON).to_le_bytes());
        let v = s.values(&spans, &bytes, None);
        assert_eq!(v.len(), 5);
        assert_eq!(v[0]["value"], -128);
        assert_eq!(v[1]["value"], -2);
        assert_eq!(v[3]["value"], 129);
        assert_eq!(v[4]["bits"], 1);
        assert_eq!(v[4]["bitsHigh"], 0x3ff00000);
        assert!(s.values(&spans, &bytes[..11], None).is_empty());
        s.watches[4].address = 0x21fffc;
        assert!(s.watches[4].span(&s.memory, None).is_none());
        s.watches[0].address = 0x21ffff;
        assert_eq!(s.watches[0].span(&s.memory, None), Some((0x21fffc, 4)));
    }

    #[test]
    fn shared_aliases_preserve_explicit_slave_addresses() {
        for (hart, bus) in [(0, 0x01000000), (1, 0x01180000)] {
            for (local, slave) in [(0, bus), (0x80000, bus + 0x40000)] {
                assert_eq!(ram_policy("hpm6750", hart, local, 4), Some((slave, true)));
                assert_eq!(
                    ram_policy("hpm6750", 1 - hart, slave, 4),
                    Some((slave, false))
                );
                assert_eq!(ram_policy("hpm6750", hart, local + 0x3fffc, 8), None);
            }
        }
        assert_eq!(ram_policy("hpm6750", 2, 0, 4), None);
        assert_eq!(ram_policy("hpm6750", 0, u32::MAX, 4), None);
    }

    #[test]
    fn live_skips_cacheable_ram_and_aliases_but_progbuf_reads_them() {
        assert_eq!(live_bus("hpm5151", 0x3fffc, 4), Some(0x3fffc));
        assert_eq!(live_bus("hpm5151", 0x200000, 4), Some(0x200000));
        assert_eq!(live_bus("hpm5151", 0xf0207ffc, 4), Some(0xf0207ffc));
        for a in [
            0x3fffc, 0x21fffc, 0xf0207ffc, 0xfffffffc, 0xf0000000, 0x200001,
        ] {
            assert_eq!(live_bus("hpm5151", a, 8), None);
        }
        let mut s = Session {
            memory: "hpm5151".into(),
            payload: 512,
            ..Default::default()
        };
        for address in [0, 0x200000, 0xf0200000, 0xf4001800] {
            s.watches.push(Watch {
                halt_only: false,
                id: None,
                address,
                ty: "u32".into(),
                type_name: None,
            });
        }
        assert_eq!(s.spans(None), [(0, 4), (0x200000, 4), (0xf0200000, 4)]);
        assert_eq!(
            s.plan_spans(None, true),
            [(0, 4), (0x200000, 4), (0xf0200000, 4)]
        );
        s.watches.push(Watch {
            id: None,
            address: 0x200001,
            ty: "u8".into(),
            type_name: None,
            halt_only: true,
        });
        assert_eq!(s.plan_spans(None, true), [(0, 4), (0xf0200000, 4)]);
        assert!(s.spans(None).contains(&(0x200000, 4)));
    }

    #[test]
    fn slave_alias_needs_a_complete_noncacheable_elf_word() {
        let mut image = Image::default();
        let mut s = Session {
            memory: "hpm6750".into(),
            payload: 512,
            ..Default::default()
        };
        for address in [0x0103ffe1, 0x3ffe0] {
            s.watches.push(Watch {
                id: None,
                address,
                halt_only: false,
                ty: "u8".into(),
                type_name: None,
            });
        }
        assert_eq!(s.spans(None), [(0x0103ffe0, 4), (0x3ffe0, 4)]);
        assert!(s.plan_spans(None, true).is_empty());
        image.noncacheable = vec![(0x0103ffe1, 0x0103ffe4)];
        assert!(s.plan_spans(Some(&image), true).is_empty());
        image.noncacheable = vec![(0x0103ffe0, 0x0103ffe4)];
        assert_eq!(s.plan_spans(Some(&image), true).len(), 2);
        s.watches[0].halt_only = true;
        assert!(s.plan_spans(Some(&image), true).is_empty());
        assert_eq!(live_bus("hpm6750", 0x0107fffc, 8), None);
        assert_eq!(live_bus("hpm6750", 0x011ffffc, 8), None);
    }

    #[test]
    fn watch_budget_excludes_mmio_and_incomplete_words() {
        let mut s = Session {
            memory: "hpm5151".into(),
            payload: 264,
            ..Default::default()
        };
        for address in [
            0xf000_0000,
            0x200001,
            0x200000,
            0x21fffc,
            0x220000,
            0x200100,
        ] {
            s.watches.push(Watch {
                halt_only: false,
                id: None,
                address,
                ty: "i32".into(),
                type_name: None,
            });
        }
        let spans = s.spans(None);
        assert_eq!(spans, [(0x200000, 4), (0x21fffc, 4)]);
        let values = s.values(&spans, &[255, 255, 255, 255, 1, 2], None);
        assert_eq!(values.len(), 1);
        assert_eq!(values[0]["value"], -1);
        s.payload = 256;
        assert!(s.spans(None).is_empty());
    }

    #[test]
    fn compact_snapshot_excludes_templates_and_fingerprints() {
        let mut s = Session::default();
        s.points.push(Point {
            id: "b".into(),
            hit_count: 7,
            log_message: Some("private".into()),
            ..Default::default()
        });
        s.points.push(Point {
            id: "w".into(),
            access: Some("write".into()),
            ..Default::default()
        });
        assert_eq!(s.snapshot(), json!({"generation":0,"hits":[["b",7]]}));
    }

    #[test]
    fn hit_gate_and_nonstop_log() {
        let ctx = Context {
            image: None,
            stop: None,
            regs: &[0, 10, 0x200000],
            hits: 3,
            memory: vec![],
            missing: Default::default(),
        };
        let mut p = Point {
            condition: Some("ra + 2 == 12 && sp > 0".into()),
            hit_condition: Some("% 2 == 1".into()),
            log_message: Some("n={hit} ra={x1}".into()),
            ..Default::default()
        };
        assert_eq!(p.decide(&ctx).unwrap(), (false, Some("n=3 ra=10".into())));
        p.log_message = None;
        assert!(p.decide(&ctx).unwrap().0);
        p.hit_condition = Some("4".into());
        assert!(!p.decide(&ctx).unwrap().0);
        p.condition = Some("missing == 0".into());
        assert!(p.decide(&ctx).is_err());
    }
}
