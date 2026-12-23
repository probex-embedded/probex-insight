// SPDX-License-Identifier: BSD-3-Clause
//! Immutable, image-scoped DWARF indexes. No target I/O or WebView callbacks.
#[path = "debug_image/entry.rs"]
mod entry;
#[path = "debug_image/location.rs"]
mod location;
#[cfg(not(target_arch = "wasm32"))]
use crate::probex_usb::ProbeXUsbState;
use gimli::{self as g, LittleEndian, UnwindSection};
use location::{Snapshot, Storage};
use object::{Object, ObjectSection, ObjectSymbol};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
#[cfg(not(target_arch = "wasm32"))]
use tauri::State;

type R<'a> = g::EndianSlice<'a, LittleEndian>;
type Lines = BTreeMap<u32, (u32, usize, u32)>;
#[derive(Default)]
pub struct Images {
    next: AtomicU64,
    active: Mutex<Option<Arc<Image>>>,
    pending: Mutex<HashMap<u64, Arc<Image>>>,
}
impl Images {
    pub fn current(&self) -> Option<Arc<Image>> {
        self.active.lock().ok()?.clone()
    }
    pub(crate) fn get(&self, id: u64) -> Result<Arc<Image>, String> {
        self.current()
            .filter(|i| i.id == id)
            .ok_or_else(|| "ELF 已切换".into())
    }
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    noncacheable: Vec<(u32, u32)>,
    id: u64,
    files: Vec<String>,
    source_versions: HashMap<String, Value>,
    rows: Vec<(u32, u32, usize, u32)>,
    statements: Vec<u32>,
    unit_count: usize,
    types: HashMap<String, Value>,
    variables: Vec<Value>,
}
#[derive(Default)]
pub struct Image {
    pub(crate) noncacheable: Vec<(u32, u32)>,
    id: u64,
    arm: bool,
    pub(crate) freertos: bool,
    zephyr_current: Option<u32>,
    andes: bool,
    files: Vec<String>,
    lines: Lines,
    statements: std::collections::BTreeSet<u32>,
    code: BTreeMap<u32, Vec<u8>>,
    functions: BTreeMap<u32, (u64, String)>,
    pub(crate) symbols: HashMap<String, (u32, String, u32)>,
    pub(crate) types: HashMap<String, Value>,
    calls: HashMap<u32, Option<entry::Site>>,
    cfi: BTreeMap<u32, Rule>,
    locals: HashMap<String, Vec<Local>>,
    inline_sites: HashMap<String, Vec<InlineSite>>,
    exidx: BTreeMap<u32, u32>,
}
#[cfg(not(target_arch = "wasm32"))]
#[tauri::command]
pub async fn probex_index_elf(
    request: tauri::ipc::Request<'_>,
    state: State<'_, ProbeXUsbState>,
) -> Result<Metadata, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary ELF".into());
    };
    let bytes = bytes.clone();
    let id = state.images.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (image, meta) =
        tauri::async_runtime::spawn_blocking(move || parse(&bytes, id).map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())??;
    let mut pending = state
        .images
        .pending
        .lock()
        .map_err(|_| "Index unavailable")?;
    if pending.len() >= 8 {
        return Err("Too many pending ELF imports".into());
    }
    pending.insert(id, Arc::new(image));
    Ok(meta)
}
#[cfg(not(target_arch = "wasm32"))]
#[tauri::command]
pub fn probex_finish_elf(
    id: u64,
    activate: bool,
    state: State<'_, ProbeXUsbState>,
) -> Result<(), String> {
    let image = state
        .images
        .pending
        .lock()
        .map_err(|_| "Index unavailable")?
        .remove(&id)
        .ok_or("Unknown ELF import")?;
    if activate {
        let old = state
            .images
            .active
            .lock()
            .map_err(|_| "Index unavailable")?
            .replace(image);
        drop(old);
    }
    Ok(())
}

// Only a file-level Tag_RISCV_arch can opt into vendor-specific opcodes.
fn andes_rv32(data: &[u8]) -> object::read::Result<bool> {
    use object::{elf::FileHeader32, read::elf::AttributesSection};
    let attrs =
        AttributesSection::<FileHeader32<object::LittleEndian>>::new(object::LittleEndian, data)?;
    let mut vendors = attrs.subsections()?;
    while let Some(vendor) = vendors.next()? {
        if vendor.vendor() != b"riscv" {
            continue;
        }
        let mut scopes = vendor.subsubsections();
        while let Some(scope) = scopes.next()? {
            if scope.tag() != 1 {
                continue;
            }
            let mut fields = scope.attributes();
            while let Some(tag) = fields.read_tag()? {
                if tag & 1 == 0 {
                    fields.read_integer()?;
                } else {
                    let value = fields.read_string()?;
                    if tag == 5 {
                        let isa = value.to_ascii_lowercase();
                        return Ok(isa.starts_with(b"rv32")
                            && isa
                                .split(|b| *b == b'_')
                                .any(|ext| ext.starts_with(b"xandes")));
                    }
                }
            }
        }
    }
    Ok(false)
}

pub(crate) fn parse(
    bytes: &[u8],
    id: u64,
) -> Result<(Image, Metadata), Box<dyn std::error::Error>> {
    let obj = object::File::parse(bytes)?;
    if !obj.is_little_endian() || obj.is_64() {
        return Err("Expected little-endian ELF32".into());
    }
    let mut image = Image {
        id,
        arm: obj.architecture() == object::Architecture::Arm,
        // The port restore entry is usually STT_NOTYPE, not a function.
        freertos: obj.symbols().any(|s| {
            !s.is_undefined() && s.name().ok() == Some("freertos_restore_context_from_stack")
        }),
        andes: obj.architecture() == object::Architecture::Riscv32
            && obj
                .section_by_name(".riscv.attributes")
                .is_some_and(|section| section.data().and_then(andes_rv32).unwrap_or(false)),
        ..Default::default()
    };
    let mut meta = Metadata {
        id,
        ..Default::default()
    };
    for section in obj.sections() {
        if section.kind() == object::SectionKind::Text {
            image
                .code
                .insert(section.address() as u32, section.data()?.to_vec());
        }
        let object::SectionFlags::Elf { sh_flags } = section.flags() else {
            continue;
        };
        if sh_flags & 7 != 3 || section.size() == 0 {
            continue;
        } // WRITE | ALLOC, never executable
        let name = section.name().unwrap_or_default().to_ascii_lowercase();
        if name == ".noncacheable" || name.starts_with(".noncacheable.") {
            let start = section.address() as u32;
            if let Some(end) = start.checked_add(section.size() as u32) {
                image.noncacheable.push((start, end));
            }
        }
    }
    // HPM SDK linker scripts can reserve a larger uncached arena than
    // the output sections that happen to be populated in this build.
    let boundary = |name: &str| {
        obj.symbols()
            .find(|s| !s.is_undefined() && s.is_global() && s.name().ok() == Some(name))
            .map(|s| s.address() as u32)
    };
    if let (Some(start), Some(end)) = (
        boundary("__noncacheable_start__"),
        boundary("__noncacheable_end__"),
    ) {
        if start < end {
            image.noncacheable.push((start, end));
        }
    }
    meta.noncacheable = image.noncacheable.clone();
    for s in obj.symbols().filter(|s| {
        !s.is_undefined()
            && matches!(
                s.kind(),
                object::SymbolKind::Data | object::SymbolKind::Text
            )
    }) {
        if let Ok(name) = s.name() {
            if name == "_kernel_thread_info_offsets" && s.size() >= 40 {
                // Zephyr's exported size_t table, RV32: version, current, threads...
                image.zephyr_current = s
                    .section_index()
                    .and_then(|i| obj.section_by_index(i).ok())
                    .and_then(|section| section.data_range(s.address(), 8).ok().flatten())
                    .and_then(|bytes| Some(u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?)));
            }
            let ty = if s.kind() == object::SymbolKind::Text {
                "code"
            } else {
                "uint32_t"
            };
            image.symbols.insert(
                name.into(),
                (s.address() as u32, ty.into(), s.size() as u32),
            );
        }
    }
    for s in obj
        .symbols()
        .filter(|s| s.kind() == object::SymbolKind::Text && !s.is_undefined())
    {
        if let Ok(name) = s.name() {
            let addr = s.address() as u32 & !1;
            image.functions.insert(addr, (s.size(), name.to_owned()));
        }
    }
    let load = |id: g::SectionId| -> Result<_, object::Error> {
        obj.section_by_name(id.name())
            .map(|s| s.uncompressed_data())
            .transpose()
            .map(Option::unwrap_or_default)
    };
    let sections = g::DwarfSections::load(load)?;
    let dwarf = sections.borrow(|data| R::new(data, LittleEndian));
    let mut units = dwarf.units();
    let mut names = HashMap::new();
    while let Some(header) = units.next()? {
        let unit = dwarf.unit(header)?;
        if let Some(program) = unit.line_program.clone() {
            meta.unit_count += 1;
            let mut rows = program.rows();
            let mut discriminator = None;
            let mut prev = None;
            let mut paths = HashMap::new();
            while let Some((header, row)) = rows.next_row()? {
                let addr = row.address() as u32;
                if let Some((start, file, line)) = prev.take() {
                    if start < addr {
                        image.lines.insert(start, (addr, file, line));
                    }
                }
                if row.end_sequence() {
                    discriminator = None;
                    continue;
                }
                let Some(line) = row.line() else { continue };
                // Optimized GCC can emit several zero-width views before the
                // owning row at the same PC. Retain their statement markers.
                // A discriminator labels a block, not every instruction in it.
                let block = row.discriminator();
                let changed = block != 0 && discriminator.is_some_and(|d| d != block);
                if row.is_stmt() || row.prologue_end() || changed {
                    image.statements.insert(addr);
                }
                if block != 0 || row.is_stmt() {
                    discriminator = Some(block);
                }
                let Some(file) = row.file(header) else {
                    continue;
                };
                let index = *paths.entry(row.file_index()).or_insert_with(|| {
                    let string = |a| {
                        dwarf
                            .attr_string(&unit, a)
                            .ok()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_default()
                    };
                    let mut path = std::path::PathBuf::new();
                    if let Some(dir) = unit.comp_dir {
                        path.push(dir.to_string_lossy().as_ref())
                    }
                    if let Some(dir) = file.directory(header) {
                        path.push(string(dir))
                    }
                    path.push(string(file.path_name()));
                    let path = path.to_string_lossy().replace('\\', "/");
                    *names.entry(path.clone()).or_insert_with(|| {
                        let digest = (header.file_has_md5() && *file.md5() != [0; 16])
                            .then(|| format!("{:032x}", u128::from_be_bytes(*file.md5())));
                        if digest.is_some() || file.timestamp() != 0 || file.size() != 0 {
                            meta.source_versions.insert(path.clone(), json!({
                                "md5": digest, "size": file.size(), "timestamp": file.timestamp()
                            }));
                        }
                        meta.files.push(path);
                        meta.files.len() - 1
                    })
                });
                prev = Some((addr, index, line.get() as u32));
            }
        }
        collect_types(&dwarf, &unit, &mut meta, &mut image)?;
    }
    // Resolve shadowing before attempting to read storage. An optimized-out
    // inner declaration must never fall through to an unrelated outer value.
    for locals in image.locals.values_mut() {
        locals.sort_by_key(|local| std::cmp::Reverse(local.depth));
    }
    for sites in image.inline_sites.values_mut() {
        sites.sort_by_key(|site| site.scopes.len());
    }
    image.types = meta.types.clone();
    for v in &meta.variables {
        if let (Some(name), Some(addr), Some(ty), Some(size)) = (
            v["name"].as_str(),
            v["address"].as_u64(),
            v["typeName"].as_str(),
            v["byteSize"].as_u64(),
        ) {
            if v["scope"] == "global" && size > 0 {
                image
                    .symbols
                    .insert(name.into(), (addr as u32, ty.into(), size as u32));
            }
        }
    }
    if let Some(section) = obj.section_by_name(".ARM.exidx") {
        for (i, pair) in section.data()?.as_chunks::<8>().0.iter().enumerate() {
            let delta = (i32::from_le_bytes(pair[..4].try_into()?) << 1) >> 1;
            let address = (section.address() as u32)
                .wrapping_add((i * 8) as u32)
                .wrapping_add_signed(delta);
            image
                .exidx
                .insert(address, u32::from_le_bytes(pair[4..].try_into()?));
        }
    }
    image.files = meta.files.clone();
    meta.statements = image.statements.iter().copied().collect();
    meta.rows = image
        .lines
        .iter()
        .map(|(&a, &(end, file, line))| (a, end, file, line))
        .collect();
    let mut bases = g::BaseAddresses::default();
    if let Some(text) = obj.section_by_name(".text") {
        bases = bases.set_text(text.address())
    }
    if let Some(section) = obj.section_by_name(".eh_frame") {
        let data = section.uncompressed_data()?;
        let mut eh = g::EhFrame::new(&data, LittleEndian);
        eh.set_address_size(4);
        image.read_cfi(&eh, &bases.set_eh_frame(section.address()));
    }
    let data = load(g::SectionId::DebugFrame)?;
    let mut debug = g::DebugFrame::new(&data, LittleEndian);
    debug.set_address_size(4);
    image.read_cfi(&debug, &g::BaseAddresses::default());
    Ok((image, meta))
}

struct Die {
    tag: g::DwTag,
    name: String,
    size: u64,
    ty: Option<usize>,
    fields: Vec<(String, u64, usize)>,
    count: Option<u64>,
    encoding: u16,
}
// A scope may consist of disjoint PC intervals after optimization. All enclosing
// scopes must contain the frame PC. The ranges stay in Rust, shared across DIEs.
struct InlineSite {
    call: InlineCall,
    scopes: Vec<Arc<[g::Range]>>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct InlineCall {
    name: String,
    call_file: Option<String>,
    call_line: Option<u64>,
}

fn in_scope(scopes: &[Arc<[g::Range]>], pc: u32) -> bool {
    let pc = u64::from(pc);
    scopes
        .iter()
        .all(|ranges| ranges.iter().any(|r| r.begin <= pc && pc < r.end))
}

#[derive(Default)]
struct Local {
    object_index: Option<usize>,
    missing_location: bool,
    value: Value,
    depth: isize,
    scopes: Vec<Arc<[g::Range]>>,
    fixed: Storage,
    locations: Vec<(g::Range, Storage)>,
}
// Direct locations retain the inexpensive editable path. All other
// expressions are evaluated read-only from the current stop.
fn decode_location(expr: g::Expression<R>, unit: &g::Unit<R>, cfa_base: bool) -> Storage {
    let encoding = unit.encoding();
    if encoding.address_size == 4 {
        if let Some(reg) = entry::typed_register(expr, unit) {
            return Storage::Entry(reg);
        }
    }
    decode_storage(expr, encoding, cfa_base)
}

fn decode_storage(expr: g::Expression<R>, encoding: g::Encoding, cfa_base: bool) -> Storage {
    let mut ops = expr.operations(encoding);
    if let (Ok(Some(op)), Ok(None)) = (ops.next(), ops.next()) {
        let direct = match op {
            g::Operation::Address { address } => Some(json!({"address":address})),
            g::Operation::Register { register } => Some(json!({"registerIndex": register.0})),
            g::Operation::FrameOffset { offset } if cfa_base => Some(json!({"frameOffset":offset})),
            g::Operation::RegisterOffset {
                register,
                offset,
                base_type: g::UnitOffset(0),
            } => Some(json!({"baseRegIndex":register.0,"baseRegOffset":offset})),
            _ => None,
        };
        if let Some(value) = direct {
            return Storage::Direct(value);
        }
    }
    Storage::expression(expr, encoding, cfa_base)
}

impl Local {
    fn storage(&self, pc: u32) -> Option<&Storage> {
        if self.locations.is_empty() {
            return Some(&self.fixed);
        }
        let pc = u64::from(pc);
        let mut matches = self
            .locations
            .iter()
            .filter(|(r, _)| r.begin <= pc && pc < r.end);
        let (_, value) = matches.next()?;
        // Missing or ambiguous evidence must never reuse the last register.
        (matches.next().is_none() && !matches!(value, Storage::Missing)).then_some(value)
    }
}

// DWARF 2-4 compilers may encode member offsets as a DW_OP_plus_uconst
// expression instead of a constant. Accept constants and expressions that
// reduce to a single non-negative byte offset; reject dynamic addresses.
fn member_offset_value<R: g::Reader>(
    value: g::AttributeValue<R>,
    encoding: g::Encoding,
) -> Option<u64> {
    use g::AttributeValue as A;
    if let Some(offset) = value.udata_value() {
        return Some(offset);
    }
    let A::Exprloc(expr) = value else {
        return None;
    };
    let mut ops = expr.operations(encoding);
    let offset = match ops.next().ok()? {
        None => 0,
        Some(g::Operation::PlusConstant { value }) => value,
        Some(g::Operation::UnsignedConstant { value }) => value,
        Some(g::Operation::SignedConstant { value }) => u64::try_from(value).ok()?,
        Some(_) => return None,
    };
    ops.next().ok()?.is_none().then_some(offset)
}

#[allow(non_upper_case_globals)]
fn collect_types(
    dwarf: &g::Dwarf<R>,
    unit: &g::Unit<R>,
    meta: &mut Metadata,
    image: &mut Image,
) -> g::Result<()> {
    use g::constants::*;
    use g::AttributeValue as A;
    let mut dies = BTreeMap::<usize, Die>::new();
    let mut variables = vec![];
    let mut calls = entry::Indexer::default();
    let mut parents: Vec<(usize, Option<String>, bool)> = vec![];
    let mut scopes: Vec<(isize, Arc<[g::Range]>)> = vec![];
    let mut cursor = unit.entries();
    let mut depth = 0;
    while let Some((delta, e)) = cursor.next_dfs()? {
        depth += delta;
        parents.truncate(depth as usize);
        let tag = e.tag();
        while scopes.last().is_some_and(|(level, _)| *level >= depth) {
            scopes.pop();
        }
        if matches!(
            tag,
            DW_TAG_subprogram | DW_TAG_lexical_block | DW_TAG_inlined_subroutine
        ) && (tag != DW_TAG_lexical_block
            || e.attr(DW_AT_ranges)?.is_some()
            || e.attr(DW_AT_low_pc)?.is_some())
        {
            let mut ranges = dwarf.die_ranges(unit, e)?;
            let mut parts = vec![];
            while let Some(range) = ranges.next()? {
                if range.begin < range.end {
                    parts.push(range);
                }
            }
            scopes.push((depth, parts.into()));
        }
        // Concrete inline instances carry storage, their abstract DIE carries
        // declaration information. Never inherit a different instance's location.
        let origin = match e.attr_value(if tag == DW_TAG_call_site {
            DW_AT_call_origin
        } else {
            DW_AT_abstract_origin
        })? {
            Some(A::UnitRef(offset)) => Some(unit.entry(offset)?),
            _ => None,
        };
        let inherited = |attr| -> g::Result<_> {
            match (e.attr_value(attr)?, &origin) {
                (None, Some(decl)) => decl.attr_value(attr),
                (value, _) => Ok(value),
            }
        };
        let key = e.offset().0;
        let mut scope = parents.last().and_then(|p| p.1.clone());
        let name = inherited(DW_AT_name)?
            .and_then(|v| dwarf.attr_string(unit, v).ok())
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        calls.visit(image, unit, dwarf, e, parents.last().map(|p| p.0), &name);
        let num = |attr| {
            e.attr_value(attr)
                .ok()
                .flatten()
                .and_then(|v| v.udata_value())
        };
        if tag == DW_TAG_inlined_subroutine && !name.is_empty() {
            if let Some(function) = &scope {
                let call_file = match e.attr_value(DW_AT_call_file)? {
                    Some(A::FileIndex(index)) => unit
                        .line_program
                        .as_ref()
                        .and_then(|p| p.header().file(index))
                        .and_then(|file| dwarf.attr_string(unit, file.path_name()).ok())
                        .map(|path| {
                            path.to_string_lossy()
                                .rsplit(['/', '\\'])
                                .next()
                                .unwrap_or_default()
                                .to_owned()
                        }),
                    _ => None,
                };
                image
                    .inline_sites
                    .entry(function.clone())
                    .or_default()
                    .push(InlineSite {
                        call: InlineCall {
                            name: name.clone(),
                            call_file,
                            call_line: num(DW_AT_call_line),
                        },
                        scopes: scopes.iter().map(|(_, ranges)| ranges.clone()).collect(),
                    });
            }
        }
        let ty = match inherited(DW_AT_type)? {
            Some(A::UnitRef(r)) => Some(r.0),
            _ => None,
        };
        let mut cfa_base = parents.last().is_some_and(|p| p.2);
        if tag == DW_TAG_subprogram {
            scope = Some(name.clone());
            cfa_base = match e.attr_value(DW_AT_frame_base)? {
                Some(A::Exprloc(expr)) => {
                    let mut ops = expr.operations(unit.encoding());
                    matches!(ops.next(), Ok(Some(g::Operation::CallFrameCFA)))
                        && matches!(ops.next(), Ok(None))
                }
                _ => false,
            };
        }
        let parent = parents.last().and_then(|p| dies.get_mut(&p.0));
        match tag {
            DW_TAG_member => {
                if let (Some(parent), Some(t)) = (parent, ty) {
                    let offset = e
                        .attr_value(DW_AT_data_member_location)?
                        .and_then(|v| member_offset_value(v, unit.encoding()));
                    // Byte-addressed fields only. A bit field cannot be written as its storage unit.
                    if e.attr(DW_AT_bit_size)?.is_some()
                        || (parent.tag != DW_TAG_union_type && offset.is_none())
                    {
                        parents.push((key, scope, cfa_base));
                        continue;
                    }
                    parent.fields.push((name, offset.unwrap_or(0), t))
                }
            }
            DW_TAG_subrange_type => {
                if let Some(p) = parent {
                    let count = num(DW_AT_count)
                        .or_else(|| num(DW_AT_upper_bound)?.checked_add(1))
                        .unwrap_or(0);
                    p.count = Some(p.count.unwrap_or(1).checked_mul(count).unwrap_or(0));
                }
            }
            DW_TAG_variable | DW_TAG_formal_parameter if !name.is_empty() => {
                let mut v = json!({"name":name,"scope":if scope.is_some(){"local"}else{"global"},"isParameter":tag==DW_TAG_formal_parameter});
                if let Some(s) = &scope {
                    v["subprogramName"] = json!(s)
                }
                let mut locations = vec![];
                let location = e.attr_value(DW_AT_location)?;
                let constant = inherited(DW_AT_const_value)?;
                let missing_location = location.is_none()
                    && constant.is_none()
                    && e.attr(DW_AT_declaration)?.is_none();
                let mut fixed = Storage::Missing;
                match location {
                    Some(A::Exprloc(expr)) => {
                        fixed = decode_location(expr, unit, cfa_base);
                        if let Storage::Direct(fields) = &fixed {
                            v.as_object_mut()
                                .unwrap()
                                .extend(fields.as_object().unwrap().clone());
                        }
                    }
                    Some(attr) if scope.is_some() => {
                        if let Some(mut list) = dwarf.attr_locations(unit, attr)? {
                            while let Some(entry) = list.next()? {
                                locations.push((
                                    entry.range,
                                    decode_location(entry.data, unit, cfa_base),
                                ));
                            }
                        }
                    }
                    None if scope.is_some() => {
                        if let Some(attr) = constant {
                            fixed = Storage::constant(attr);
                        }
                    }
                    _ => {}
                }
                let local = scope.clone().map(|function| {
                    (
                        function,
                        Local {
                            object_index: None,
                            depth,
                            locations,
                            fixed,
                            missing_location,
                            scopes: scopes.iter().map(|(_, ranges)| ranges.clone()).collect(),
                            ..Local::default()
                        },
                    )
                });
                variables.push((ty, v, local));
            }
            DW_TAG_base_type
            | DW_TAG_enumeration_type
            | DW_TAG_structure_type
            | DW_TAG_union_type
            | DW_TAG_typedef
            | DW_TAG_pointer_type
            | DW_TAG_array_type
            | DW_TAG_const_type
            | DW_TAG_volatile_type
            | DW_TAG_restrict_type => {
                let encoding = match e.attr_value(DW_AT_encoding)? {
                    Some(A::Encoding(x)) => x.0 as u16,
                    _ => 0,
                };
                dies.insert(
                    key,
                    Die {
                        tag,
                        name,
                        size: num(DW_AT_byte_size).unwrap_or(if tag == DW_TAG_pointer_type {
                            4
                        } else {
                            0
                        }),
                        ty,
                        fields: vec![],
                        count: None,
                        encoding,
                    },
                );
            }
            _ => {}
        }
        parents.push((key, scope, cfa_base));
    }
    let resolve = |mut key: Option<usize>| {
        let mut name = String::new();
        let mut mult = 1u64;
        let mut array = false;
        for _ in 0..32 {
            let Some(d) = key.and_then(|k| dies.get(&k)) else {
                break;
            };
            if name.is_empty() {
                name = d.name.clone()
            }
            match d.tag {
                DW_TAG_array_type => {
                    array = true;
                    mult = mult.checked_mul(d.count.unwrap_or(0)).unwrap_or(0);
                }
                DW_TAG_typedef | DW_TAG_const_type | DW_TAG_volatile_type
                | DW_TAG_restrict_type => {}
                _ => {
                    let kind = if array {
                        "array"
                    } else {
                        match d.tag {
                            DW_TAG_structure_type => "struct",
                            DW_TAG_union_type => "union",
                            DW_TAG_pointer_type => "pointer",
                            _ => match d.encoding {
                                4 => "float",
                                7 | 8 => "uint",
                                _ => "int",
                            },
                        }
                    };
                    if name.is_empty() {
                        name = if kind == "pointer" {
                            "void *"
                        } else {
                            "<anonymous>"
                        }
                        .into()
                    }
                    return (name, d.size.saturating_mul(mult), kind, Some(d));
                }
            }
            key = d.ty;
        }
        (name, 0, "unknown", None)
    };
    for (&key, d) in &dies {
        if d.name.is_empty() {
            continue;
        }
        let (name, size, kind, base) = resolve(Some(key));
        if size == 0 {
            continue;
        }
        let category = match kind {
            "struct" | "union" | "array" | "pointer" => kind,
            _ => "base",
        };
        let mut def = json!({"name": name, "byteSize": size, "kind": category, "scalarKind": kind});
        if let Some(base) = base.filter(|_| matches!(kind, "struct" | "union")) {
            let mut fields = Vec::new();
            for (n, off, t) in &base.fields {
                let (ty, size, kind, _) = resolve(Some(*t));
                let kind = if kind == "union" { "struct" } else { kind };
                let mut field = json!({
                    "name": n, "offset": off, "typeName": ty, "byteSize": size, "kind": kind
                });
                if kind == "struct" {
                    field["structTypeName"] = json!(ty);
                }
                fields.push(field);
            }
            def["fields"] = Value::Array(fields);
        }
        meta.types.insert(name, def);
    }
    let scalar = |d: &Die| match (d.tag, d.encoding, d.size) {
        (DW_TAG_pointer_type, _, 4) => Some("pointer"),
        (DW_TAG_base_type, 4, 4 | 8) => Some("float"),
        (DW_TAG_base_type, 5 | 6, 1 | 2 | 4) => Some("int"),
        (DW_TAG_base_type, 7 | 8, 1 | 2 | 4) => Some("uint"),
        _ => None,
    };
    for (ty, mut v, local) in variables {
        let (mut name, size, kind, base) = resolve(ty);
        if let Some(d) = base.filter(|_| kind == "array" && size > 0) {
            if let Some(element) = scalar(d) {
                let count = size / d.size;
                v["array"] = json!({"count":count,"stride":d.size,"kind":element});
                name = format!("{name}[{count}]");
            }
        }
        v["scalarKind"] = json!(kind);
        v["typeName"] = json!(name);
        v["byteSize"] = json!(size);
        if let Some((function, mut local)) = local {
            if local.scopes.iter().any(|ranges| ranges.is_empty()) {
                continue; // Abstract declaration, no executable range.
            }
            // Layouts belong to the actual DIE, not a globally unique type
            // name. Send them once with ELF metadata, not on every step.
            if kind == "struct" && (1..=256).contains(&size) {
                let mut fields = Vec::new();
                for (field, offset, t) in base.into_iter().flat_map(|d| &d.fields) {
                    let (ty, width, member_kind, member) = resolve(Some(*t));
                    let Some(k) = member.and_then(scalar) else {
                        continue;
                    };
                    if field.is_empty()
                        || member_kind != k
                        || offset.checked_add(width).is_none_or(|end| end > size)
                    {
                        continue;
                    }
                    fields.push(json!({
                        "name":field, "offset":offset, "kind":k, "byteSize":width, "typeName":ty
                    }));
                }
                if !fields.is_empty() {
                    v["localFields"] = Value::Array(fields);
                }
            }
            if v.get("localFields").is_some() || v.get("array").is_some() {
                local.object_index = Some(meta.variables.len());
            }
            local.value = v.clone();
            image.locals.entry(function).or_default().push(local);
        }
        meta.variables.push(v)
    }
    Ok(())
}

struct Rule {
    end: u64,
    base: usize,
    offset: i64,
    saved: Vec<(usize, Restore)>,
}
enum Restore {
    Memory(i64),
    Value(i64),
    Reg(usize),
    Unavailable,
}
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Frame {
    #[serde(skip_serializing_if = "Option::is_none")]
    interrupt: Option<u32>,
    level: usize,
    function_name: String,
    address: u32,
    sp: u32,
    source_file: Option<String>,
    source_line: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    locals: Vec<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable_locals: Vec<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    objects: Vec<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    inline_calls: Vec<InlineCall>,
}
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub line: Vec<u32>,
    pub call: Option<(u32, u32)>,
    pub out: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail: Option<u32>,
}
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stop {
    pub id: u64,
    pc: u32,
    frames: Vec<Frame>,
    pub plan: Plan,
}

impl Stop {
    pub(crate) fn caller_sp(&self) -> Option<u32> {
        let top = self.frames.first()?;
        if !top.inline_calls.is_empty() {
            return Some(top.sp);
        }
        self.frames.get(1).map(|f| f.sp)
    }

    pub(crate) fn trace_frames(&self) -> Vec<Value> {
        self.frames
            .iter()
            .take(8)
            .map(|f| {
                serde_json::json!({
                  "function":f.function_name,"pc":f.address,"sp":f.sp,
                  "file":f.source_file,"line":f.source_line
                })
            })
            .collect()
    }

    pub(crate) fn local(&self, name: &str) -> Option<&Value> {
        let frame = self.frames.first()?;
        frame
            .locals
            .iter()
            .chain(&frame.unavailable_locals)
            .find(|v| v["name"] == name)
    }
}
use crate::arm_context::arm_exception_kind;
pub use crate::arm_context::ArmUnwindContext;
const ARM_EXTENDED_INTEGRITY_SIGNATURE: u32 = 0xfefa_125a;
const ARM_BASIC_INTEGRITY_SIGNATURE: u32 = 0xfefa_125b;

impl Image {
    fn read_cfi<'a, S: UnwindSection<R<'a>>>(&mut self, section: &S, bases: &g::BaseAddresses) {
        let mut entries = section.entries(bases);
        let mut ctx = g::UnwindContext::new();
        while let Ok(Some(entry)) = entries.next() {
            let g::CieOrFde::Fde(partial) = entry else {
                continue;
            };
            let Ok(fde) = partial.parse(S::cie_from_offset) else {
                continue;
            };
            let Ok(mut rows) = fde.rows(section, bases, &mut ctx) else {
                continue;
            };
            while let Ok(Some(row)) = rows.next_row() {
                let g::CfaRule::RegisterAndOffset { register, offset } = row.cfa() else {
                    continue;
                };
                let mut saved = vec![];
                for (reg, rule) in row.registers() {
                    if reg.0 >= 32 {
                        continue;
                    }
                    let restore = match rule {
                        g::RegisterRule::Offset(n) => Restore::Memory(*n),
                        g::RegisterRule::ValOffset(n) => Restore::Value(*n),
                        g::RegisterRule::Register(r) => Restore::Reg(r.0 as usize),
                        g::RegisterRule::SameValue => continue,
                        _ => Restore::Unavailable,
                    };
                    saved.push((reg.0 as usize, restore));
                }
                if row.start_address() < row.end_address() {
                    self.cfi.insert(
                        row.start_address() as u32,
                        Rule {
                            end: row.end_address(),
                            base: register.0 as usize,
                            offset: *offset,
                            saved,
                        },
                    );
                }
            }
        }
    }
    fn location(&self, pc: u32) -> Option<(usize, u32)> {
        let (_, &(end, file, line)) = self.lines.range(..=pc).next_back()?;
        (pc < end).then_some((file, line))
    }
    pub(crate) fn matches_andes_word(&self, pc: u32, word: u32) -> bool {
        self.andes
            && self
                .code
                .range(..=pc)
                .next_back()
                .is_some_and(|(&start, data)| {
                    data.get((pc - start) as usize..)
                        .is_some_and(|bytes| bytes.starts_with(&word.to_le_bytes()))
                })
    }
    fn instruction(&self, pc: u32) -> Option<(u32, bool)> {
        let (&start, data) = self.code.range(..=pc).next_back()?;
        let bytes = data.get((pc - start) as usize..)?;
        let lo = u16::from_le_bytes(bytes.get(..2)?.try_into().ok()?);
        if self.arm {
            if lo < 0xe800 {
                return Some((2, lo & 0xff87 == 0x4780));
            }
            let hi = u16::from_le_bytes(bytes.get(2..4)?.try_into().ok()?);
            return Some((
                4,
                lo & 0xf800 == 0xf000 && (hi & 0xd000 == 0xd000 || hi & 0xd001 == 0xc000),
            ));
        }
        if lo & 3 != 3 {
            return Some((
                2,
                lo & 0xe003 == 0x2001 || (lo & 0xf07f == 0x9002 && lo & 0xf80 != 0),
            ));
        }
        if bytes.len() < 4 || lo & 31 == 31 {
            return None;
        }
        let link = matches!((lo >> 7) & 31, 1 | 5);
        Some((4, link && (lo & 127 == 0x6f || lo & 0x707f == 0x67)))
    }
    // An inline call has no link register of its own. Only use a range
    // boundary if the remaining instructions fall through to the caller.
    fn step_out_target(&self, pc: u32, ra: Option<u32>) -> Option<u32> {
        let Some((&start, (size, name))) = self.functions.range(..=pc).next_back() else {
            return ra;
        };
        let Some(site) = self
            .inline_sites
            .get(name)
            .and_then(|sites| sites.iter().rev().find(|site| in_scope(&site.scopes, pc)))
        else {
            return ra;
        };
        if self.arm {
            return None;
        }
        let end = site
            .scopes
            .iter()
            .flat_map(|ranges| ranges.iter())
            .filter(|r| r.begin <= pc as u64 && (pc as u64) < r.end)
            .map(|r| r.end)
            .min()?;
        let end = u32::try_from(end).ok()?;
        if u64::from(end - start) >= *size
            || end - pc > 512
            || self.location(end).is_none()
            || in_scope(&site.scopes, end)
        {
            return None;
        }
        let mut at = pc;
        while at < end {
            let (width, _) = self.instruction(at)?;
            let (&base, bytes) = self.code.range(..=at).next_back()?;
            let offset = (at - base) as usize;
            let op = u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?);
            if (width == 4 && matches!(op & 127, 0x63 | 0x67 | 0x6f | 0x73))
                || (width == 2
                    && (matches!(op & 0xe003, 0x2001 | 0xa001 | 0xc001 | 0xe001)
                        || op & 0xe07f == 0x8002))
            {
                return None;
            }
            at = at.checked_add(width)?;
        }
        (at == end).then_some(end)
    }

    pub(crate) fn task_pointer(&self) -> Option<u32> {
        let zephyr = self.zephyr_current.and_then(|offset| {
            let (base, ty, size) = self.symbols.get("_kernel")?;
            if ty == "code" || *base == 0 || offset % 4 != 0 || offset.checked_add(4)? > *size {
                return None;
            }
            base.checked_add(offset)
        });
        // g_readytorun.head identifies the current thread only on UP.
        let nuttx = self.symbols.get("g_tcbinfo").and_then(|_| {
            let (addr, ty, size) = if let Some(r) = self.symbols.get("g_running_tasks") {
                if r.2 != 4 {
                    return None;
                }
                r
            } else {
                if self.symbols.contains_key("g_assignedtasks") {
                    return None;
                }
                let r = self.symbols.get("g_readytorun")?;
                if r.2 != 8 {
                    return None;
                }
                r
            };
            (*size > 0 && ty != "code" && *addr != 0 && addr % 4 == 0).then_some(*addr)
        });
        let mut roots = [
            ("pxCurrentTCB", self.freertos),
            (
                "rt_current_thread",
                self.symbols.contains_key("rt_schedule"),
            ),
            (
                "_tx_thread_current_ptr",
                self.symbols.contains_key("_tx_thread_created_ptr"),
            ),
            ("OSTCBCurPtr", self.symbols.contains_key("OSTickCtr")),
        ]
        .into_iter()
        .filter_map(|(name, kernel)| {
            let (addr, ty, size) = self.symbols.get(name)?;
            (kernel && *size == 4 && ty != "code" && *addr != 0 && addr % 4 == 0).then_some(*addr)
        })
        .chain(zephyr)
        .chain(nuttx);
        let root = roots.next()?;
        roots.next().is_none().then_some(root)
    }

    pub(crate) fn indirect_jump(&self, pc: u32) -> Option<(u8, i32)> {
        if self.arm {
            return None;
        }
        let (&base, bytes) = self.code.range(..=pc).next_back()?;
        let data = bytes.get((pc - base) as usize..)?;
        let lo = u16::from_le_bytes(data.get(..2)?.try_into().ok()?);
        let (reg, offset) = if lo & 0xf07f == 0x8002 {
            ((lo >> 7) as u8 & 31, 0)
        } else {
            let word = u32::from_le_bytes(data.get(..4)?.try_into().ok()?);
            if word & 0x7fff != 0x67 {
                return None;
            }
            ((word >> 15) as u8 & 31, (word as i32) >> 20)
        };
        // Exclude normal and alternate link registers.
        (!matches!(reg, 0 | 1 | 5)).then_some((reg, offset))
    }

    pub(crate) fn tail_entry(&self, pc: u32, dest: u32) -> bool {
        self.functions.contains_key(&dest)
            && self.instruction(dest).is_some()
            && self
                .functions
                .range(..=pc)
                .next_back()
                .is_some_and(|(&start, (size, _))| start != dest && u64::from(pc - start) < *size)
    }

    // A direct non-link jump to a different known function entry reuses
    // the caller's link. Never treat an intra-function loop as a tail call.
    fn tail_jump(&self, pc: u32) -> bool {
        if self.arm {
            return false;
        }
        let Some((&base, bytes)) = self.code.range(..=pc).next_back() else {
            return false;
        };
        let Some(data) = bytes.get((pc - base) as usize..) else {
            return false;
        };
        if data.len() < 2 {
            return false;
        }
        let lo = u16::from_le_bytes([data[0], data[1]]) as u32;
        let offset = if lo & 0xe003 == 0xa001 {
            let imm = ((lo >> 12 & 1) << 11)
                | ((lo >> 11 & 1) << 4)
                | ((lo >> 9 & 3) << 8)
                | ((lo >> 8 & 1) << 10)
                | ((lo >> 7 & 1) << 6)
                | ((lo >> 6 & 1) << 7)
                | ((lo >> 3 & 7) << 1)
                | ((lo >> 2 & 1) << 5);
            ((imm << 20) as i32) >> 20
        } else if lo & 0xfff == 0x6f && data.len() >= 4 {
            let word = u32::from_le_bytes(data[..4].try_into().unwrap());
            let imm = (word >> 31) << 20
                | (word & 0xff000)
                | ((word >> 20 & 1) << 11)
                | ((word >> 21 & 1023) << 1);
            ((imm << 11) as i32) >> 11
        } else {
            return false;
        };
        let dest = pc.wrapping_add_signed(offset);
        self.functions.contains_key(&dest)
            && self
                .functions
                .range(..=pc)
                .next_back()
                .is_some_and(|(&start, (size, _))| start != dest && u64::from(pc - start) < *size)
    }

    fn inline_site(&self, pc: u32) -> Option<&InlineSite> {
        let (_, (_, name)) = self.functions.range(..=pc).next_back()?;
        self.inline_sites
            .get(name)?
            .iter()
            .rev()
            .find(|site| in_scope(&site.scopes, pc))
    }

    pub(crate) fn plan(&self, pc: u32, ra: Option<u32>) -> Plan {
        let mut plan = Plan {
            out: ra
                .and_then(|r| self.step_out_target(pc, Some(r)))
                .map(|a| a & !1)
                .filter(|&a| a != 0 && a != 0xfffffffe && (!self.arm || a < 0xffffffe0)),
            ..Default::default()
        };
        let loc = self.location(pc);
        let inline = self.inline_site(pc);
        let mut addr = pc;
        for _ in 0..12 {
            let Some((size, call)) = self.instruction(addr) else {
                break;
            };
            let Some(next) = addr.checked_add(size) else {
                break;
            };
            if self.tail_jump(addr) || self.indirect_jump(addr).is_some() {
                plan.tail = Some(addr);
                plan.line.push(addr);
                break;
            }
            if call {
                plan.call = Some((addr, next));
                break;
            }
            plan.line.push(addr);
            if loc.is_none()
                || self.location(next) != loc
                || self.statements.contains(&next)
                || inline.is_some_and(|s| !in_scope(&s.scopes, next))
            {
                break;
            }
            addr = next;
        }
        if plan.line.is_empty() && plan.call.is_none() {
            plan.line.push(pc)
        }
        plan
    }
    pub(crate) fn valid_return(&self, ra: u32) -> bool {
        self.call_site(ra).is_some()
    }
    fn call_site(&self, ra: u32) -> Option<u32> {
        [4, 2].into_iter().find_map(|size| {
            let pc = ra.checked_sub(size)?;
            (self.instruction(pc) == Some((size, true))).then_some(pc)
        })
    }
    // Compact ARM EHABI personality 0. Reject unsupported bytecode without
    // committing any partial register updates.
    fn compact_arm(
        &self,
        addr: u32,
        mut regs: [Option<u32>; 32],
        read: impl Fn(u32) -> Option<u32>,
    ) -> Option<[Option<u32>; 32]> {
        let (_, data) = self.exidx.range(..=addr).next_back()?;
        let [0x80, a, b, c] = data.to_be_bytes() else {
            return None;
        };
        let mut sp = regs[13]?;
        let mut ops = [a, b, c].into_iter();
        while let Some(op) = ops.next() {
            let mask = match op {
                0..=63 => {
                    sp = sp.checked_add(4 + 4 * u32::from(op))?;
                    continue;
                }
                64..=127 => {
                    sp = sp.checked_sub(4 + 4 * u32::from(op & 63))?;
                    continue;
                }
                0x90..=0x9f if op != 0x9d && op != 0x9f => {
                    sp = regs[(op & 15) as usize]?;
                    continue;
                }
                0xa0..=0xaf => {
                    ((1u32 << (1 + (op & 7))) - 1) << 4 | if op & 8 != 0 { 1 << 14 } else { 0 }
                }
                0x80..=0x8f => (u32::from(op & 15) << 12) | (u32::from(ops.next()?) << 4),
                0xb0 => break,
                _ => return None,
            };
            if mask == 0 || mask & (1 << 13) != 0 {
                return None;
            }
            for reg in 4..16 {
                if mask & (1 << reg) != 0 {
                    regs[reg.min(14)] = Some(read(sp)?);
                    sp = sp.checked_add(4)?;
                }
            }
        }
        regs[13] = Some(sp);
        Some(regs)
    }

    fn inline_calls(&self, name: &str, pc: u32) -> Vec<InlineCall> {
        self.inline_sites
            .get(name)
            .into_iter()
            .flatten()
            .filter(|site| in_scope(&site.scopes, pc))
            .map(|site| site.call.clone())
            .collect()
    }

    fn frame_locals(
        &self,
        name: &str,
        pc: u32,
        snapshot: Snapshot,
    ) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
        let Some(locals) = self.locals.get(name) else {
            return Default::default();
        };
        let mut seen = std::collections::HashSet::new();

        let mut objects = Vec::new();
        let mut unavailable = Vec::new();
        let values = locals
            .iter()
            .filter(|local| in_scope(&local.scopes, pc))
            .filter(|local| local.value["name"].as_str().is_some_and(|name| seen.insert(name)))
            .take(128)
            .filter_map(|local| {
                let v = &local.value;
                // A missing location differs from an unsupported expression or
                // an incomplete snapshot. Do not invent a numeric placeholder.
                if local.missing_location || (!local.locations.is_empty() &&
                    !local.locations.iter().any(|(r, _)| r.begin <= pc as u64 && (pc as u64) < r.end)) {
                    unavailable.push(json!({"name":v["name"], "typeName":v["typeName"],
                        "reason": if local.missing_location {"noLocation"} else {"outsideRange"}}));
                    return None;
                }
                let storage = local.storage(pc);
                let size = v["byteSize"].as_u64()? as usize;
                if matches!(v["scalarKind"].as_str(), Some("struct" | "array" | "union")) {
                    let address = match storage {
                        Some(Storage::Direct(fields)) => snapshot.object_address(fields, size),
                        _ => None,
                    };
                    if let (Some(index), Some(address)) = (local.object_index, address) {
                        objects.push(json!({"index":index, "address":address, "name":v["name"]}));
                    } else {
                        unavailable.push(json!({"name":v["name"],"typeName":v["typeName"],"reason":"incomplete"}));
                    }
                    return None;
                }
                let wide = size == 8 && v["scalarKind"] == "float";
                if (!matches!(size, 1 | 2 | 4) && !wide)
                    || matches!(v["scalarKind"].as_str(), Some("unknown"))
                {
                    return None;
                }
                let (raw, location, address, read_only) = match storage {
                    Some(Storage::Direct(fields)) => {
                        let Some((raw, label, address)) = snapshot.direct(fields, size, self.arm) else {
                            if fields.get("address").is_none() {
                                unavailable.push(json!({"name":v["name"],"typeName":v["typeName"],"reason":"incomplete"}));
                            }
                            return None;
                        };
                        (raw, label, address, false)
                    }
                    other => {
                        let Some((bits, label)) = other.and_then(|location| snapshot.computed(location, size)) else {
                            unavailable.push(json!({"name":v["name"],"typeName":v["typeName"],"reason":"incomplete"}));
                            return None;
                        };
                        (bits, label.to_owned(), None, true)
                    }
                };
                let mut item = json!({
                    "name": v["name"], "typeName": v["typeName"], "isParameter": v["isParameter"],
                    "locationLabel": location, "raw": raw as u32, "byteSize": size, "scalarKind": v["scalarKind"]
                });
                if read_only { item["readOnly"] = json!(true); }
                if wide {item["bitsHigh"] = json!(raw >> 32);}
                if let Some(addr) = address {
                    item["address"] = json!(addr);
                }
                Some(item)
            })
            .collect();
        (values, unavailable, objects)
    }

    pub fn stop(&self, pc: u32, regs: [Option<u32>; 32], stack: &[u8]) -> Stop {
        self.unwind(pc, regs, stack, None, ArmUnwindContext::default())
    }
    pub fn stop_with_context(
        &self,
        pc: u32,
        regs: [Option<u32>; 32],
        stack: &[u8],
        context: ArmUnwindContext,
    ) -> Stop {
        self.unwind(pc, regs, stack, None, context)
    }
    pub(crate) fn hart_stop(&self, registers: &[u32], stack: &[u8]) -> Option<Stop> {
        let pc = *registers.get(32)?;
        let trap = registers
            .get(38)
            .filter(|&&cause| cause >> 31 == 1)
            .map(|&cause| (registers[36] & !3, registers[37], cause & 0x7fffffff));
        Some(self.unwind(
            pc,
            std::array::from_fn(|i| registers.get(i).copied()),
            stack,
            trap,
            ArmUnwindContext::default(),
        ))
    }
    fn unwind(
        &self,
        pc: u32,
        mut regs: [Option<u32>; 32],
        stack: &[u8],
        mut trap: Option<(u32, u32, u32)>,
        arm_context: ArmUnwindContext,
    ) -> Stop {
        let (sp, lr) = if self.arm { (13, 14) } else { (2, 1) };
        let base = regs[sp].unwrap_or_default();
        let word = |addr: u32| -> Option<u32> {
            let off = addr.checked_sub(base)? as usize;
            Some(u32::from_le_bytes(
                stack.get(off..)?.get(..4)?.try_into().ok()?,
            ))
        };
        let add = |a: u32, b: i64| u32::try_from(i64::from(a).checked_add(b)?).ok();
        let mut frames = vec![];
        let mut addr = pc & !1;
        let mut ret = None;
        let vector_base = trap.map(|t| t.0);
        while frames.len() < 64 {
            let Some(top) = regs[sp] else { break };
            if frames
                .iter()
                .any(|f: &Frame| f.sp == top && f.address == addr)
            {
                break;
            }
            let loc = self.location(addr);
            let name = self
                .functions
                .range(..=addr)
                .next_back()
                .filter(|(&start, (size, _))| *size == 0 || u64::from(addr - start) < *size)
                .map(|(_, (_, name))| name.clone())
                .unwrap_or_else(|| format!("0x{addr:08x}"));
            frames.push(Frame {
                interrupt: None,
                inline_calls: self.inline_calls(&name, addr),
                unavailable_locals: vec![],
                objects: vec![],
                locals: vec![],
                level: frames.len(),
                function_name: name,
                address: addr,
                sp: top,
                source_file: loc.map(|(i, _)| {
                    self.files[i]
                        .rsplit('/')
                        .next()
                        .unwrap_or_default()
                        .to_owned()
                }),
                source_line: loc.map(|(_, line)| line),
            });
            let mut caller = regs;
            let mut frame_base = None;
            if let Some((_, rule)) = self
                .cfi
                .range(..=addr)
                .next_back()
                .filter(|(_, r)| u64::from(addr) < r.end)
            {
                let Some(cfa) = regs
                    .get(rule.base)
                    .copied()
                    .flatten()
                    .and_then(|r| add(r, rule.offset))
                else {
                    break;
                };
                if cfa < top {
                    break;
                }
                for (reg, r) in &rule.saved {
                    caller[*reg] = match r {
                        Restore::Memory(off) => add(cfa, *off).and_then(word),
                        Restore::Value(off) => add(cfa, *off),
                        Restore::Reg(i) => regs.get(*i).copied().flatten(),
                        Restore::Unavailable => None,
                    }
                }
                caller[sp] = Some(cfa);
                frame_base = Some(cfa);
            } else if self.arm {
                if let Some(saved) = self.compact_arm(addr, regs, word) {
                    caller = saved;
                }
            }
            // RV32 outer registers were filtered at the previous unwind.
            // ARM compact frames still expose only stack evidence.
            let mut known = [None; 32];
            known[sp] = Some(top);
            let evidence = if !self.arm || frames.len() == 1 {
                &regs
            } else {
                &known
            };
            if let Some(frame) = frames.last_mut() {
                (frame.locals, frame.unavailable_locals, frame.objects) = self.frame_locals(
                    &frame.function_name,
                    addr,
                    Snapshot {
                        regs: evidence,
                        cfa: frame_base,
                        base,
                        stack,
                        entry: frame_base
                            .and_then(|_| self.entry_evidence(&frame.function_name, &caller)),
                    },
                );
                if frame.level != 0 {
                    for local in &mut frame.locals {
                        local["readOnly"] = json!(true);
                    }
                }
            }
            // The live CSRs describe only the deepest trap. Older levels need
            // their own saved pair, located by DWARF in that exact CFI frame.
            if vector_base.is_some_and(|vector| {
                self.functions
                    .get(&vector)
                    .is_some_and(|(size, _)| addr >= vector && u64::from(addr - vector) < *size)
            }) {
                let Some(cfa) = frame_base else { break };
                let frame = frames.last_mut().unwrap();
                let saved = |names: &[&str]| {
                    frame.locals.iter().find_map(|item| {
                        let slot = u32::try_from(item["address"].as_u64()?).ok()?;
                        if !names.contains(&item["name"].as_str()?)
                            || item["byteSize"] != 4
                            || slot < top
                            || slot.checked_add(4)? > cfa
                            || slot % 4 != 0
                        {
                            return None;
                        }
                        word(slot)
                    })
                };
                // After a nested mret the live MEPC still belongs to the
                // child until the handler restores its own CSRs.
                let live = trap.take().map(|(_, epc, cause)| (epc, cause));
                let pair = saved(&["mepc", "saved_mepc", "epc"])
                    .zip(saved(&["mcause", "saved_mcause", "cause"]))
                    .filter(|(_, cause)| cause >> 31 == 1)
                    .map(|(epc, cause)| (epc, cause & 0x7fffffff));
                let Some((epc, cause)) = (if frame.level != 0 || self.call_site(addr).is_some() {
                    pair.or(live)
                } else {
                    live
                }) else {
                    break;
                };
                if epc & 1 != 0 || self.instruction(epc).is_none() {
                    break;
                }
                frame.interrupt = Some(cause);
                if frames.len() == 1 {
                    ret = Some(epc);
                }
                addr = epc;
                regs = caller;
                continue;
            }
            let Some(raw) = caller[lr] else { break };
            let is_exception = self.arm
                && if arm_context.armv8m {
                    matches!(raw >> 24, 0xfe | 0xff)
                } else {
                    raw >= 0xffff_ffe0
                };
            if is_exception {
                let Some(frame) = caller[sp] else { break };
                let Some((extended_fp, additional)) = arm_exception_kind(raw, arm_context) else {
                    break;
                };
                if additional > 0 {
                    let Some(signature) = word(frame) else {
                        break;
                    };
                    if signature
                        != (if extended_fp {
                            ARM_EXTENDED_INTEGRITY_SIGNATURE
                        } else {
                            ARM_BASIC_INTEGRITY_SIGNATURE
                        })
                    {
                        break;
                    }
                }
                let Some(xpsr) = frame.checked_add(additional + 0x1c).and_then(word) else {
                    break;
                };
                let frame_size = additional
                    + 0x20
                    + if extended_fp { 0x48 } else { 0 }
                    + if xpsr & (1 << 9) != 0 { 4 } else { 0 };
                if frame.checked_add(frame_size - 4).and_then(word).is_none() {
                    break;
                }
                let Some(saved) = frame.checked_add(additional + 0x18).and_then(word) else {
                    break;
                };
                caller[lr] = frame.checked_add(additional + 0x14).and_then(word);
                caller[sp] = frame.checked_add(frame_size);
                addr = saved & !1;
            } else {
                let ra = raw & !1;
                if frames.len() == 1 {
                    ret = Some(ra)
                }
                let Some(call) = self.call_site(ra) else {
                    break;
                };
                addr = call;
                caller[lr] = None;
                if !self.arm {
                    for (index, value) in caller.iter_mut().enumerate() {
                        if index != sp && (frame_base.is_none() || !entry::preserved(index)) {
                            *value = None;
                        }
                    }
                }
            }
            regs = caller;
        }
        Stop {
            id: self.id,
            pc,
            frames,
            plan: self.plan(pc & !1, ret),
        }
    }
}
#[derive(serde::Deserialize)]
pub struct Context {
    pc: u32,
    regs: [Option<u32>; 32],
    stack: Vec<u8>,
}

impl Context {
    pub(crate) fn evaluate(self, image: &Image, unwind: ArmUnwindContext) -> Stop {
        image.stop_with_context(self.pc, self.regs, &self.stack, unwind)
    }
}

// A complete RTOS refresh takes one IPC round trip, independent of task count.
#[cfg(not(target_arch = "wasm32"))]
#[tauri::command]
pub async fn probex_debug_stops(
    id: u64,
    contexts: Vec<Context>,
    context: Option<ArmUnwindContext>,
    state: State<'_, ProbeXUsbState>,
) -> Result<Vec<Stop>, String> {
    let image = state.images.get(id)?;
    let unwind = context.unwrap_or_default();
    Ok(contexts
        .into_iter()
        .map(|ctx| ctx.evaluate(&image, unwind))
        .collect())
}
// The source identity comes from the current line table. A directory
// substitution may relocate it but may not change its file name.
#[cfg(not(target_arch = "wasm32"))]
#[tauri::command]
pub async fn probex_source_file(
    id: u64,
    path: String,
    elf_file: Option<usize>,
    relocate: Option<bool>,
    pc: u32,
    state: State<'_, ProbeXUsbState>,
    files: State<'_, crate::workspace_files::Files>,
) -> Result<crate::workspace_files::Selection, String> {
    let image = state.images.get(id)?;
    let (index, _) = image.location(pc).ok_or("地址没有源码映射")?;
    let original = image.files.get(index).ok_or("无效的源码索引")?.clone();
    let registry = files.inner().clone();
    let selection = tokio::task::spawn_blocking(move || {
        if relocate == Some(true) {
            registry.relocated_source(&original, elf_file.ok_or("缺少 ELF 目录")?, &image.files)
        } else {
            registry.resolve_source(&original, &path, elf_file)
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    state.images.get(id)?;
    Ok(selection)
}

#[cfg(not(target_arch = "wasm32"))]
#[tauri::command]
pub fn probex_source_plan(
    id: u64,
    pc: u32,
    ra: Option<u32>,
    state: State<'_, ProbeXUsbState>,
) -> Result<Plan, String> {
    Ok(state.images.get(id)?.plan(pc & !1, ra))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indirect_tail_requires_runtime_function_entry() {
        let mut image = Image::default();
        image.functions.insert(0x100, (12, "wrapper".into()));
        image.functions.insert(0x10c, (2, "callee".into()));
        // c.jr a1, ret, jalr x0,-4(a0), jalr ra,0(a0), ret
        image.code.insert(
            0x100,
            vec![
                0x82, 0x85, 0x82, 0x80, 0x67, 0, 0xc5, 0xff, 0xe7, 0, 5, 0, 0x82, 0x80,
            ],
        );
        assert_eq!(image.indirect_jump(0x100), Some((11, 0)));
        assert_eq!(image.indirect_jump(0x102), None);
        assert_eq!(image.indirect_jump(0x104), Some((10, -4)));
        assert_eq!(image.indirect_jump(0x108), None);
        assert!(!image.tail_entry(0x104, 0x100));
        assert!(!image.tail_entry(0x104, 0x108));
        assert!(image.tail_entry(0x104, 0x10c));
        image.arm = true;
        assert_eq!(image.indirect_jump(0x100), None);
    }

    #[test]
    fn task_pointer_obeys_zephyr_bounds_and_nuttx_uniprocessor_layout() {
        let mut img = Image::default();
        img.symbols
            .insert("_kernel".into(), (0x200000, "uint32_t".into(), 64));
        for (offset, expected) in [
            (None, None),
            (Some(20), Some(0x200014)),
            (Some(63), None),
            (Some(64), None),
            (Some(u32::MAX), None),
        ] {
            img.zephyr_current = offset;
            assert_eq!(img.task_pointer(), expected);
        }
        img.symbols
            .insert("g_tcbinfo".into(), (0x80000000, "uint32_t".into(), 24));
        img.symbols
            .insert("g_readytorun".into(), (0x200080, "uint32_t".into(), 8));
        assert_eq!(img.task_pointer(), Some(0x200080));
        img.symbols
            .insert("g_assignedtasks".into(), (0x200100, "uint32_t".into(), 16));
        assert_eq!(img.task_pointer(), None);
        img.symbols
            .insert("g_running_tasks".into(), (0x200200, "uint32_t".into(), 8));
        assert_eq!(img.task_pointer(), None);
        img.symbols.remove("g_assignedtasks");
        img.symbols.get_mut("g_running_tasks").unwrap().2 = 4;
        assert_eq!(img.task_pointer(), Some(0x200200));
        img.zephyr_current = Some(20);
        assert_eq!(img.task_pointer(), None);
    }

    #[test]
    fn current_task_requires_one_unambiguous_kernel() {
        for (root, marker) in [
            ("rt_current_thread", "rt_schedule"),
            ("OSTCBCurPtr", "OSTickCtr"),
            ("_tx_thread_current_ptr", "_tx_thread_created_ptr"),
        ] {
            let mut img = Image::default();
            img.symbols
                .insert(root.into(), (0x2000, "uint32_t".into(), 4));
            assert_eq!(img.task_pointer(), None);
            img.symbols
                .insert(marker.into(), (0x3000, "code".into(), 4));
            assert_eq!(img.task_pointer(), Some(0x2000));
            img.freertos = true;
            img.symbols
                .insert("pxCurrentTCB".into(), (0x2004, "uint32_t".into(), 4));
            assert_eq!(img.task_pointer(), None);
        }
    }

    #[test]
    fn direct_tail_jump_requires_a_different_function_and_no_link() {
        let mut image = Image::default();
        image.functions.insert(0x100, (8, "wrapper".into()));
        image.functions.insert(0x108, (4, "callee".into()));
        // c.j +8, c.j +2 (local), jal x0,+4, jal ra,+4
        image.code.insert(
            0x100,
            vec![0x21, 0xa0, 5, 0xa0, 0x6f, 0, 0x40, 0, 0xef, 0, 0x40, 0],
        );
        image.functions.insert(0x10c, (4, "next".into()));
        assert!(image.tail_jump(0x100));
        assert!(!image.tail_jump(0x102));
        assert!(image.tail_jump(0x104));
        assert!(!image.tail_jump(0x108));
        image.arm = true;
        assert!(!image.tail_jump(0x100));
    }

    #[test]
    fn vendor_opcode_requires_arch_tag_and_exact_text() {
        let mut attrs = *b"A\x22\0\0\0riscv\0\x01\x18\0\0\0\x04\x10\x05rv32i_xandes5p0\0";
        assert!(andes_rv32(&attrs).unwrap());
        assert!(!andes_rv32(&attrs[..20]).unwrap_or(false));
        attrs[18] = 7;
        assert!(!andes_rv32(&attrs).unwrap());
        let mut image = Image::default();
        let word = 0x48e2c4abu32;
        image.code.insert(0x102, word.to_le_bytes().to_vec());
        assert!(!image.matches_andes_word(0x102, word));
        image.andes = true;
        assert!(image.matches_andes_word(0x102, word));
        assert!(!image.matches_andes_word(0x102, word ^ 1));
        assert!(!image.matches_andes_word(0x104, word));
    }

    #[test]
    fn source_ranges_are_half_open_and_file_scoped() {
        let mut image = Image::default();
        image.code.insert(0x100, vec![1, 0, 1, 0, 0xef, 0, 0, 0]);
        image.lines.insert(0x100, (0x104, 0, 7));
        image.lines.insert(0x104, (0x108, 1, 7));
        let plan = image.plan(0x100, None);
        assert_eq!(plan.line, [0x100, 0x102]);
        assert_eq!(plan.call, None);
        assert_eq!(image.location(0x108), None);
        image.lines.insert(0x104, (0x108, 0, 7));
        assert_eq!(image.plan(0x100, None).call, Some((0x104, 0x108)));
        assert_eq!(image.plan(0x104, None).line.len(), 0);
        image.statements.insert(0x102);
        assert_eq!(image.plan(0x100, None).line, [0x100]);
        assert_eq!(image.plan(0x100, None).call, None);
    }
    #[test]
    fn returns_and_non_link_jumps_are_not_calls() {
        let mut image = Image::default();
        // jal x0, jalr x0, c.jr ra, ebreak, c.jalr ra, c.jal
        image.code.insert(
            0,
            vec![
                0x6f, 0, 0, 0, 0x67, 0x80, 0, 0, 0x82, 0x80, 2, 0x90, 0x82, 0x90, 1, 0x20,
            ],
        );
        for pc in [0, 4, 8, 10] {
            assert_eq!(image.plan(pc, None).call, None)
        }
        for pc in [12, 14] {
            assert_eq!(image.plan(pc, None).call, Some((pc, pc + 2)))
        }
        image.arm = true;
        image
            .code
            .insert(0, vec![0, 0xf0, 0, 0xf8, 0x80, 0x47, 0x70, 0x47]);
        assert_eq!(image.call_site(4), Some(0));
        assert_eq!(image.call_site(6), Some(4));
        assert_eq!(image.plan(6, None).call, None);
    }
    #[test]
    fn saved_ra_overrides_live_ra_and_truncated_stack_stops() {
        let mut image = Image::default();
        image.code.insert(0x100, vec![1, 0x20]);
        image.cfi.insert(
            0x200,
            Rule {
                base: 2,
                end: 0x210,
                offset: 16,
                saved: vec![(1, Restore::Memory(-4))],
            },
        );
        let mut regs = [None; 32];
        regs[1] = Some(0x210);
        regs[2] = Some(0x8000);
        let mut stack = [0; 16];
        stack[12..].copy_from_slice(&0x102u32.to_le_bytes());
        let stop = image.stop(0x202, regs, &stack);
        assert_eq!(stop.frames.len(), 2);
        assert_eq!(stop.frames[1].address, 0x100);
        assert_eq!(stop.frames[1].sp, 0x8010);
        assert_eq!(stop.plan.out, Some(0x102));
        assert_eq!(image.stop(0x202, regs, &stack[..15]).plan.out, None);
    }

    #[test]
    fn location_list_changes_register_and_does_not_leak_into_gaps() {
        let local = Local {
            locations: vec![
                (
                    g::Range { begin: 10, end: 12 },
                    Storage::Direct(json!({"registerIndex": 15})),
                ),
                (
                    g::Range { begin: 12, end: 18 },
                    Storage::Direct(json!({"registerIndex": 12})),
                ),
                (g::Range { begin: 16, end: 22 }, Storage::Missing),
            ],
            ..Local::default()
        };
        assert!(matches!(local.storage(10), Some(Storage::Direct(v)) if v["registerIndex"] == 15));
        assert!(matches!(local.storage(12), Some(Storage::Direct(v)) if v["registerIndex"] == 12));
        for pc in [9, 16, 18, 22] {
            assert!(local.storage(pc).is_none());
        }
    }

    #[test]
    fn scoped_locals_respect_disjoint_ranges_and_shadow_unavailable_values() {
        let mut image = Image::default();
        let inner = Local {
            object_index: None,
            locations: vec![],
            missing_location: false,
            fixed: Storage::Direct(json!({"registerIndex":11})),
            value: json!({"name":"x","byteSize":4}),
            depth: 3,
            scopes: vec![
                vec![g::Range { begin: 10, end: 20 }].into(),
                vec![
                    g::Range { begin: 8, end: 12 },
                    g::Range { begin: 16, end: 22 },
                ]
                .into(),
            ],
        };
        let outer = Local {
            fixed: Storage::Direct(json!({"registerIndex":10})),
            value: json!({"name":"x","byteSize":4}),
            ..Local::default()
        };
        image.locals.insert("f".into(), vec![inner, outer]);
        let read = |pc, inner_value| {
            let mut regs = [None; 32];
            regs[10] = Some(17);
            regs[11] = inner_value;
            let (values, _, _) = image.frame_locals(
                "f",
                pc,
                Snapshot {
                    regs: &regs,
                    cfa: None,
                    base: 0,
                    stack: &[],
                    entry: None,
                },
            );
            assert!(values.len() <= 1);
            values.first().and_then(|v| v["raw"].as_u64())
        };
        for pc in [8, 12, 15, 20] {
            assert_eq!(read(pc, Some(42)), Some(17));
        }
        for pc in [10, 11, 16, 19] {
            assert_eq!(read(pc, Some(42)), Some(42));
            assert_eq!(read(pc, None), None);
        }
    }

    #[test]
    fn inline_context_does_not_create_physical_frames_or_fake_values() {
        let mut image = Image::default();
        image.functions.insert(100, (30, "main".into()));
        let ranges = |begin, end| Arc::<[g::Range]>::from(vec![g::Range { begin, end }]);
        let outer = ranges(104, 120);
        let inner = ranges(110, 124);
        let site = |name: &str, scopes| InlineSite {
            call: InlineCall {
                name: name.into(),
                call_file: None,
                call_line: Some(5),
            },
            scopes,
        };
        image.inline_sites.insert(
            "main".into(),
            vec![
                site("first", vec![outer.clone()]),
                site("second", vec![outer.clone(), inner]),
            ],
        );
        image.locals.insert(
            "main".into(),
            vec![Local {
                value: json!({"name":"x","byteSize":4}),
                scopes: vec![outer],
                missing_location: true,
                ..Local::default()
            }],
        );
        let mut regs = [None; 32];
        regs[2] = Some(0x8000);
        image.lines.insert(120, (124, 0, 9));
        image.code.insert(110, vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0]);
        assert_eq!(image.plan(110, Some(200)).out, Some(120));
        image.code.insert(110, vec![1, 0xa0]);
        assert_eq!(image.plan(110, Some(200)).out, None);
        image.lines.clear();
        let stop = image.stop(110, regs, &[]);
        assert_eq!(stop.frames.len(), 1);
        assert_eq!(stop.frames[0].inline_calls[1].name, "second");
        assert!(stop.frames[0].locals.is_empty());
        assert_eq!(stop.local("x").unwrap()["reason"], "noLocation");
        assert!(stop.local("x").unwrap().get("raw").is_none());
        assert!(image.stop(120, regs, &[]).frames[0].inline_calls.is_empty());
        assert!(image.stop(120, regs, &[]).local("x").is_none());
    }

    #[test]
    fn caller_locals_use_stack_evidence_not_live_arguments() {
        let mut image = Image::default();
        image.code.insert(0x100, vec![1, 0x20]);
        image.functions.insert(0x100, (4, "main".into()));
        image.locals.insert(
            "main".into(),
            vec![
                json!({"name":"saved","byteSize":4,"frameOffset":-4}),
                json!({"name":"clobbered","byteSize":4,"registerIndex":10}),
            ]
            .into_iter()
            .map(|value| Local {
                fixed: Storage::Direct(value.clone()),
                value,
                ..Local::default()
            })
            .collect(),
        );
        image.cfi.insert(
            0x100,
            Rule {
                base: 2,
                end: 0x104,
                offset: 4,
                saved: vec![],
            },
        );
        let mut regs = [None; 32];
        regs[1] = Some(0x102);
        regs[2] = Some(0x8000);
        regs[10] = Some(123);
        let stop = image.stop(0x202, regs, &[42, 0, 0, 0]);
        assert_eq!(stop.frames[1].locals.len(), 1);
        assert_eq!(stop.frames[1].locals[0]["raw"], 42);
        assert!(stop.local("saved").is_none());
        assert!(image.stop(0x202, regs, &[42]).frames[1].locals.is_empty());
    }

    #[test]
    fn local_values_require_complete_evidence() {
        let mut image = Image::default();
        image.locals.insert(
            "f".into(),
            vec![
                json!({"name":"arg","byteSize":4,"registerIndex":10}),
                json!({"name":"saved","byteSize":2,"frameOffset":-2,"scalarKind":"uint"}),
                json!({"name":"aggregate","byteSize":2,"frameOffset":-2,"scalarKind":"struct"}),
                json!({"name":"unavailable","byteSize":4}),
            ]
            .into_iter()
            .map(|value| Local {
                fixed: Storage::Direct(value.clone()),
                value,
                ..Local::default()
            })
            .collect(),
        );
        let mut regs = [None; 32];
        regs[10] = Some(123);
        let (items, _, _) = image.frame_locals(
            "f",
            0,
            Snapshot {
                regs: &regs,
                cfa: Some(0x8004),
                base: 0x8000,
                stack: &[0, 0, 0x34, 0x12],
                entry: None,
            },
        );
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["raw"], 123);
        assert_eq!(items[1]["raw"], 0x1234);
        assert_eq!(items[1]["scalarKind"], "uint");
        assert_eq!(
            image
                .frame_locals(
                    "f",
                    0,
                    Snapshot {
                        regs: &regs,
                        cfa: Some(0x8004),
                        base: 0x8000,
                        stack: &[0; 3],
                        entry: None
                    }
                )
                .0
                .len(),
            1
        );
    }

    #[test]
    fn arm_compact_restores_lr_and_stops_on_truncated_stack() {
        let mut image = Image {
            arm: true,
            ..Default::default()
        };
        image.exidx.insert(0x200, 0x80a8b0b0);
        image.code.insert(0x100, vec![0, 0xf0, 0, 0xf8]);
        let mut regs = [None; 32];
        regs[13] = Some(0x8000);
        let data = [0, 0, 0, 0, 5, 1, 0, 0];
        let stop = image.stop(0x202, regs, &data);
        assert_eq!(stop.frames[1].sp, 0x8008);
        assert_eq!(stop.frames[1].address, 0x100);
        assert_eq!(stop.plan.out, Some(0x104));
        assert_eq!(image.stop(0x202, regs, &data[..7]).frames.len(), 1);
    }
    #[test]
    fn native_arm_exception_layout_matches_v7_and_v8_security_rules() {
        let classic = ArmUnwindContext {
            armv8m: false,
            trust_zone: false,
        };
        assert_eq!(arm_exception_kind(0xffff_fff9, classic), Some((false, 0)));
        assert_eq!(arm_exception_kind(0xffff_ffe9, classic), Some((true, 0)));
        let secured = ArmUnwindContext {
            armv8m: true,
            trust_zone: true,
        };
        assert_eq!(
            arm_exception_kind(0xffff_ffdd, secured),
            Some((false, 0x28))
        );
        assert_eq!(arm_exception_kind(0xffff_ffb1, secured), Some((false, 0)));
        let no_security = ArmUnwindContext {
            armv8m: true,
            trust_zone: false,
        };
        assert_eq!(arm_exception_kind(0xffff_ffdd, no_security), None);
        // FNC_RETURN is not an exception frame and must stop unwinding.
        assert_eq!(arm_exception_kind(0xfefe_fffd, secured), None);
        assert_eq!(
            arm_exception_kind(0xffff_fffc, secured),
            Some((false, 0x28))
        );
        assert_eq!(arm_exception_kind(0xffff_ffff, secured), None);
    }

    #[test]
    fn native_arm_unwind_matches_shared_ts_frame_vectors() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/arm-unwind-vectors.json"))
                .unwrap();
        for key in ["classic", "trustZone"] {
            let vector = &fixture[key];
            let lr = vector["lr"].as_u64().unwrap() as u32;
            let context = ArmUnwindContext {
                armv8m: vector["armv8m"].as_bool().unwrap(),
                trust_zone: vector["trustZone"].as_bool().unwrap(),
            };
            let frame_size = vector["frameSize"].as_u64().unwrap() as u32;
            let pc_offset = vector["pcOffset"].as_u64().unwrap() as u32;
            let lr_offset = vector["lrOffset"].as_u64().unwrap() as u32;
            let xpsr_offset = vector["xpsrOffset"].as_u64().unwrap() as u32;
            let mut stack = vec![0u8; frame_size as usize];
            if let Some(signature) = vector.get("signature") {
                let offset = vector["signatureOffset"].as_u64().unwrap() as usize;
                stack[offset..offset + 4]
                    .copy_from_slice(&(signature.as_u64().unwrap() as u32).to_le_bytes());
            }
            stack[pc_offset as usize..pc_offset as usize + 4]
                .copy_from_slice(&(vector["stackPc"].as_u64().unwrap() as u32).to_le_bytes());
            stack[lr_offset as usize..lr_offset as usize + 4]
                .copy_from_slice(&(vector["stackLr"].as_u64().unwrap() as u32).to_le_bytes());
            stack[xpsr_offset as usize..xpsr_offset as usize + 4]
                .copy_from_slice(&0u32.to_le_bytes());
            let mut image = Image {
                arm: true,
                ..Default::default()
            };
            image.code.insert(0x0800_0000, vec![0x00, 0xbf, 0x00, 0xbf]);
            image.code.insert(0x0800_1000, vec![0x00, 0xbf, 0x00, 0xbf]);
            let mut regs = [None; 32];
            regs[13] = Some(0x2000_0000);
            regs[14] = Some(lr);
            let stop = image.stop_with_context(0x0800_0000, regs, &stack, context);
            assert!(stop.frames.len() >= 2, "{key}: {:?}", stop.frames);
            assert_eq!(
                stop.frames[1].address,
                vector["expectedPc"].as_u64().unwrap() as u32
            );
            assert_eq!(
                stop.frames[1].sp,
                vector["expectedSp"].as_u64().unwrap() as u32
            );
        }
    }

    #[test]
    fn member_offsets_accept_constants_and_simple_location_expressions() {
        let encoding = g::Encoding {
            address_size: 4,
            format: g::Format::Dwarf32,
            version: 2,
        };
        let expr = |bytes: &'static [u8]| -> g::AttributeValue<R<'static>> {
            g::AttributeValue::Exprloc(g::Expression(g::EndianSlice::new(bytes, LittleEndian)))
        };
        let udata: g::AttributeValue<R<'static>> = g::AttributeValue::Udata(8);
        assert_eq!(member_offset_value(udata, encoding), Some(8));
        // DW_OP_plus_uconst 4 (DWARF 2 GCC member offset)
        assert_eq!(member_offset_value(expr(&[0x23, 4]), encoding), Some(4));
        // DW_OP_constu 12 + DW_OP_plus_uconst 4
        assert_eq!(
            member_offset_value(expr(&[0x10, 12, 0x23, 4]), encoding),
            None
        );
        assert_eq!(member_offset_value(expr(&[0x10, 12]), encoding), Some(12));
        // Empty expression is a zero offset; dynamic expressions are rejected.
        assert_eq!(member_offset_value(expr(&[]), encoding), Some(0));
        assert_eq!(member_offset_value(expr(&[0x22]), encoding), None);
    }
}

#[cfg(test)]
#[path = "debug_image/freertos.rs"]
mod freertos;
