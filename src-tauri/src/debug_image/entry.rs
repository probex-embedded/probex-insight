// SPDX-License-Identifier: BSD-3-Clause
//! Call-site evidence is indexed once per image, never fetched from the target.
use super::{g, Image, R};
use std::collections::HashMap;

pub(super) struct Site {
    callee: String,
    args: HashMap<u16, Option<Argument>>,
}

enum Argument {
    Literal(u32),
    Relative(g::Register, i64),
}

impl Argument {
    fn decode(op: g::Operation<R>) -> Option<Self> {
        let value = match op {
            g::Operation::UnsignedConstant { value } | g::Operation::Address { address: value } => {
                u32::try_from(value).ok()?
            }
            g::Operation::SignedConstant { value } => i32::try_from(value).ok()? as u32,
            // DW_AT_call_value describes the value itself, including for a
            // pointer. A breg here must never trigger an implicit load.
            g::Operation::RegisterOffset {
                register,
                offset,
                base_type: g::UnitOffset(0),
            } if preserved(register.0 as usize) => return Some(Self::Relative(register, offset)),
            _ => return None,
        };
        Some(Self::Literal(value))
    }
}

// RV32 integer psABI. Only cross a physical frame with its reconstructed
// stack pointer and callee-saved registers. An unknown spill stays unknown.
pub(super) fn preserved(reg: usize) -> bool {
    matches!(reg, 2 | 8 | 9 | 18..=27)
}

#[derive(Clone, Copy)]
pub(super) struct Evidence<'a> {
    site: &'a Site,
    caller: &'a [Option<u32>; 32],
}

impl Evidence<'_> {
    pub fn value(&self, register: g::Register) -> Option<u32> {
        match self.site.args.get(&register.0)?.as_ref()? {
            Argument::Literal(value) => Some(*value),
            Argument::Relative(reg, offset) => {
                let base = self.caller.get(reg.0 as usize).copied().flatten()?;
                Some(base.wrapping_add(*offset as u32))
            }
        }
    }
}

fn single(expr: g::Expression<R>, encoding: g::Encoding) -> Option<g::Operation<R>> {
    let mut ops = expr.operations(encoding);
    let op = ops.next().ok()??;
    ops.next().ok()?.is_none().then_some(op)
}

pub(super) fn register(expr: g::Expression<R>, encoding: g::Encoding) -> Option<g::Register> {
    match single(expr, encoding)? {
        g::Operation::Register { register } if register.0 < 32 => Some(register),
        _ => None,
    }
}

// GCC can describe an RV32 argument via a wider integer intermediate.
// Accept only an immediate narrowing to 32 bits: the unknown upper bits
// cannot affect the result. Never treat a breg address as a regval_type.
pub(super) fn typed_register(expr: g::Expression<R>, unit: &g::Unit<R>) -> Option<g::Register> {
    use g::{Operation as Op, ValueType as T};
    if expr.0.slice().len() > 512 {
        return None;
    }
    let mut ops = expr.operations(unit.encoding());
    let Op::EntryValue { expression } = ops.next().ok()?? else {
        return None;
    };
    let Op::RegisterOffset {
        register,
        offset: 0,
        base_type,
    } = single(g::Expression(expression), unit.encoding())?
    else {
        return None;
    };
    let integer = |offset| T::from_entry(&unit.entry(offset).ok()?).ok().flatten();
    if register.0 >= 32
        || base_type.0 == 0
        || !matches!(integer(base_type)?, T::U64 | T::I64 | T::U32 | T::I32)
    {
        return None;
    }
    let Op::Convert { base_type } = ops.next().ok()?? else {
        return None;
    };
    if !matches!(integer(base_type)?, T::U32 | T::I32) {
        return None;
    }
    let mut end = ops.next().ok()??;
    if matches!(
        end,
        Op::Convert {
            base_type: g::UnitOffset(0)
        }
    ) {
        end = ops.next().ok()??
    }
    (matches!(end, Op::StackValue) && ops.next().ok()?.is_none()).then_some(register)
}

impl Image {
    pub(super) fn entry_evidence<'a>(
        &'a self,
        callee: &str,
        caller: &'a [Option<u32>; 32],
    ) -> Option<Evidence<'a>> {
        Some(Evidence {
            site: self.entry_site(callee, caller[1]?)?,
            caller,
        })
    }

    fn entry_site(&self, callee: &str, ra: u32) -> Option<&Site> {
        let site = self.calls.get(&ra)?.as_ref()?;
        (!self.arm && site.callee == callee && self.call_site(ra).is_some()).then_some(site)
    }
}

#[derive(Default)]
pub(super) struct Indexer {
    current: Option<(usize, u32)>,
}

impl Indexer {
    #[allow(non_upper_case_globals)]
    pub fn visit(
        &mut self,
        image: &mut Image,
        unit: &g::Unit<R>,
        dwarf: &g::Dwarf<R>,
        die: &g::DebuggingInformationEntry<R>,
        parent: Option<usize>,
        name: &str,
    ) {
        use g::constants::*;
        let attr = |key| die.attr_value(key).ok().flatten();
        let expr = |key| attr(key)?.exprloc_value();
        match die.tag() {
            DW_TAG_call_site | DW_TAG_GNU_call_site => {
                self.current = None;
                let Some(ra) = attr(DW_AT_call_return_pc)
                    .or_else(|| attr(DW_AT_low_pc))
                    .and_then(|v| dwarf.attr_address(unit, v).ok().flatten())
                    .and_then(|v| u32::try_from(v).ok())
                    .filter(|v| *v != 0)
                else {
                    return;
                };
                let valid = !name.is_empty()
                    && attr(DW_AT_call_tail_call).is_none()
                    && attr(DW_AT_GNU_tail_call).is_none();
                // Ambiguous sites (e.g. folded functions) stay unavailable.
                image
                    .calls
                    .entry(ra)
                    .and_modify(|s| *s = None)
                    .or_insert_with(|| {
                        valid.then(|| Site {
                            callee: name.into(),
                            args: HashMap::new(),
                        })
                    });
                self.current = Some((die.offset().0, ra));
            }
            DW_TAG_call_site_parameter | DW_TAG_GNU_call_site_parameter => {
                let Some((_, ra)) = self.current.filter(|(key, _)| Some(*key) == parent) else {
                    return;
                };
                let Some(site) = image.calls.get_mut(&ra).and_then(Option::as_mut) else {
                    return;
                };
                let Some(reg) = expr(DW_AT_location).and_then(|e| register(e, unit.encoding()))
                else {
                    return;
                };
                let value = expr(DW_AT_call_value)
                    .or_else(|| expr(DW_AT_GNU_call_site_value))
                    .and_then(|e| single(e, unit.encoding()))
                    .and_then(Argument::decode);
                site.args
                    .entry(reg.0)
                    .and_modify(|v| *v = None)
                    .or_insert(value);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Local, Restore, Rule, Storage};
    use super::*;
    use serde_json::json;

    #[test]
    fn relative_arguments_require_preserved_registers_and_complete_spills() {
        let relative = |r, offset| {
            Argument::decode(g::Operation::RegisterOffset {
                register: g::Register(r),
                offset,
                base_type: g::UnitOffset(0),
            })
        };
        for r in [1, 5, 10, 17, 28, 31, 32] {
            assert!(relative(r, 0).is_none());
        }
        let mut image = Image::default();
        image.functions.insert(0x200, (16, "leaf".into()));
        image.functions.insert(0x100, (16, "parent".into()));
        image.code.insert(0x100, vec![1, 0x20]);
        image.calls.insert(
            0x102,
            Some(Site {
                callee: "leaf".into(),
                args: HashMap::from([(10, relative(9, 5)), (11, relative(2, -4))]),
            }),
        );
        image.locals.insert(
            "leaf".into(),
            [10, 11]
                .into_iter()
                .map(|r| Local {
                    fixed: Storage::Entry(g::Register(r)),
                    value: json!({"name":format!("arg{r}"),"byteSize":4}),
                    ..Local::default()
                })
                .collect(),
        );
        image.locals.insert(
            "parent".into(),
            [9, 10, 18]
                .into_iter()
                .map(|r| Local {
                    fixed: Storage::Direct(json!({"registerIndex":r})),
                    value: json!({"name":format!("reg{r}"),"byteSize":4}),
                    ..Local::default()
                })
                .collect(),
        );
        image.cfi.insert(
            0x200,
            Rule {
                base: 2,
                end: 0x210,
                offset: 4,
                saved: vec![(9, Restore::Memory(-4))],
            },
        );
        let mut regs = [None; 32];
        regs[1] = Some(0x102);
        regs[2] = Some(0x8000);
        regs[9] = Some(101);
        regs[10] = Some(99);
        regs[18] = Some(77);
        let stack = 33u32.to_le_bytes();
        let stop = image.stop(0x202, regs, &stack);
        assert_eq!(stop.local("arg10").unwrap()["raw"], 38);
        assert_eq!(stop.local("arg11").unwrap()["raw"], 0x8000);
        let parent = &stop.frames[1];
        assert_eq!(parent.locals.len(), 2);
        assert_eq!(parent.locals[0]["raw"], 33);
        assert_eq!(parent.locals[1]["raw"], 77);
        assert!(parent.locals.iter().all(|v| v["readOnly"] == true));
        assert_eq!(parent.unavailable_locals[0]["name"], "reg10");
        let short = image.stop(0x202, regs, &stack[..3]);
        assert_eq!(short.local("arg10").unwrap()["reason"], "incomplete");
        assert_eq!(short.frames[1].locals.len(), 1);
        assert_eq!(short.frames[1].locals[0]["name"], "reg18");
    }

    #[test]
    fn entry_uses_saved_return_pc_and_requires_unambiguous_frame_evidence() {
        let mut image = Image::default();
        image.functions.insert(0x200, (16, "callee".into()));
        image.code.insert(0x100, vec![1, 0x20, 1, 0x20]);
        for (ra, value) in [(0x102, 41), (0x104, 73)] {
            image.calls.insert(
                ra,
                Some(Site {
                    callee: "callee".into(),
                    args: HashMap::from([(10, Some(Argument::Literal(value)))]),
                }),
            );
        }
        image.locals.insert("callee".into(),[g::DW_OP_entry_value,g::DW_OP_GNU_entry_value].into_iter().map(|op| {
            let bytes=[op.0,1,g::DW_OP_reg10.0,g::DW_OP_plus_uconst.0,2,g::DW_OP_stack_value.0];
            Local{fixed:Storage::expression(g::Expression(R::new(&bytes,g::LittleEndian)),g::Encoding{
                address_size:4,format:g::Format::Dwarf32,version:5},false),
                value:json!({"name":format!("arg{}",op.0),"byteSize":4,"isParameter":true}), ..Local::default()}
        }).collect());
        let mut regs = [None; 32];
        regs[1] = Some(0x104);
        regs[2] = Some(0x8000);
        regs[10] = Some(99);
        let read = |image: &Image, stack: &[u8]| image.stop(0x202, regs, stack).frames.remove(0);
        let stack = 0x102u32.to_le_bytes();
        assert!(read(&image, &stack).locals.is_empty());
        image.cfi.insert(
            0x200,
            Rule {
                base: 2,
                end: 0x210,
                offset: 4,
                saved: vec![(1, Restore::Memory(-4))],
            },
        );
        let frame = read(&image, &stack);
        assert_eq!(frame.locals.len(), 2);
        for arg in frame.locals {
            assert_eq!(arg["raw"], 43);
            assert_eq!(arg["readOnly"], true);
            assert_eq!(arg["locationLabel"], "entry");
        }
        assert_eq!(read(&image, &0x104u32.to_le_bytes()).locals[0]["raw"], 75);
        assert_eq!(read(&image, &stack[..3]).unavailable_locals.len(), 2);
        assert!(read(&image, &0x106u32.to_le_bytes()).locals.is_empty());
        assert!(image.entry_site("other", 0x102).is_none());
        image.calls.insert(0x102, None);
        assert!(read(&image, &stack).locals.is_empty());
        image.code.clear();
        assert!(image.entry_site("callee", 0x104).is_none());
    }
}
