// SPDX-License-Identifier: BSD-3-Clause
//! Side-effect-free expression evaluation. Memory is supplied by the owner of
//! a halted session. Never dereference an address in the host process.
use crate::debug_image::{Image, Stop};
use serde_json::{json, Value};
type Result<T> = std::result::Result<T, String>;
pub struct Context<'a> {
    pub image: Option<&'a Image>,
    pub stop: Option<&'a Stop>,
    pub regs: &'a [u32],
    pub hits: u32,
    pub missing: std::cell::Cell<Option<u32>>,
    pub memory: Vec<(u32, &'a [u8])>,
}
#[derive(Default, Debug, Clone)]
struct Val {
    n: f64,
    ty: String,
    addr: Option<u32>,
    size: u32,
}
impl Val {
    fn number(n: f64) -> Self {
        Self {
            n,
            size: 4,
            ..Default::default()
        }
    }
    fn bits(&self) -> u32 {
        if self.ty == "float" {
            (self.n as f32).to_bits()
        } else {
            self.n as i64 as u32
        }
    }
    fn raw(n: u32, ty: &str, size: u32) -> Self {
        let value = if ty.contains("float") && !ty.ends_with('*') {
            f32::from_bits(n) as f64
        } else if ty.starts_with("int") || matches!(ty, "signed char" | "short" | "long") {
            match size {
                1 => n as i8 as f64,
                2 => n as i16 as f64,
                _ => n as i32 as f64,
            }
        } else {
            n as f64
        };
        Self {
            n: value,
            ty: ty.into(),
            size,
            addr: None,
        }
    }
    fn render(&self) -> Value {
        let double = self.size == 8 && self.ty.contains("double") && !self.ty.ends_with('*');
        let float = double || (self.ty.contains("float") && !self.ty.ends_with('*'));
        let hex = if double {
            format!("0x{:016x}", self.n.to_bits())
        } else {
            format!("0x{:08x}", self.bits())
        };
        let ptr = self.ty.ends_with('*') || self.ty == "code";
        let display = if ptr { hex.clone() } else { self.n.to_string() };
        let mut v = json!({"ok":true,"byteSize":self.size,"value":self.n,"isFloat":float,"formatted":display,"hex":hex,
            "watchType":if double{"f64"}else if float{"f32"}else if ptr{"hex32"}else if self.ty.starts_with("int")||self.n<0.{"i32"}else{"u32"}});
        if let Some(addr) = self.addr {
            v["address"] = json!(addr)
        }
        if !self.ty.is_empty() {
            v["typeName"] = json!(self.ty)
        }
        v
    }
}
const ALIASES: [&str; 33] = [
    "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2", "s0", "s1", "a0", "a1", "a2", "a3", "a4",
    "a5", "a6", "a7", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "t3", "t4",
    "t5", "t6", "pc",
];
fn register(name: &str) -> Option<usize> {
    let key = name.trim_start_matches('$').to_ascii_lowercase();
    if key == "fp" {
        return Some(8);
    }
    if let Some(n) = key.strip_prefix('x') {
        return n.parse().ok().filter(|i: &usize| *i < 32);
    }
    ALIASES.iter().position(|&s| s == key).or_else(|| {
        [
            "mstatus", "misa", "mie", "mtvec", "mepc", "mcause", "mtval", "mip", "dcsr",
        ]
        .iter()
        .position(|&s| s == key)
        .map(|i| i + 33)
    })
}
fn tokens(mut s: &str) -> Result<Vec<&str>> {
    if !s.is_ascii() {
        return Err("Invalid expression".into());
    }
    let mut ts = vec![];
    while !s.trim_start().is_empty() {
        s = s.trim_start();
        let n = if ["<<", ">>", "==", "!=", "<=", ">=", "&&", "||", "->"]
            .iter()
            .any(|op| s.starts_with(op))
        {
            2
        } else if s.as_bytes()[0].is_ascii_digit() {
            s.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'.')
                .count()
        } else {
            s.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$'))
                .count()
                .max(1)
        };
        ts.push(&s[..n]);
        s = &s[n..];
    }
    Ok(ts)
}
struct Parser<'a, 'b> {
    ctx: &'a Context<'a>,
    ts: &'a [&'b str],
    pos: usize,
    skip: bool,
    blocks_used: usize,
}
impl Context<'_> {
    pub fn eval(&self, expr: &str) -> Result<Value> {
        self.eval_with_reads(expr).map(|(value, _)| value)
    }
    // Memory is ordered: published snapshot first, demand-loaded blocks last.
    pub(crate) fn eval_with_reads(&self, expr: &str) -> Result<(Value, usize)> {
        let ts = tokens(expr)?;
        let mut p = Parser {
            ctx: self,
            ts: &ts,
            pos: 0,
            skip: false,
            blocks_used: 0,
        };
        let v = p.expr(0, 0)?;
        if p.pos != ts.len() || !v.n.is_finite() {
            return Err("Invalid expression result".into());
        }
        Ok((v.render(), p.blocks_used))
    }
    pub fn test(&self, expr: &str) -> Result<bool> {
        Ok(self.eval(expr)?["value"].as_f64() != Some(0.))
    }
    pub fn log(&self, mut text: &str) -> Result<String> {
        let mut out = String::new();
        while let Some((prefix, rest)) = text.split_once('{') {
            let (key, tail) = rest.split_once('}').ok_or("Missing }")?;
            out.push_str(prefix);
            out.push_str(self.eval(key)?["formatted"].as_str().unwrap_or_default());
            text = tail;
        }
        out.push_str(text);
        Ok(out)
    }
}
impl<'b> Parser<'_, 'b> {
    fn peek(&self) -> &'b str {
        self.ts.get(self.pos).copied().unwrap_or("")
    }
    fn next(&mut self) -> Result<&'b str> {
        let s = self.peek();
        if s.is_empty() {
            return Err("Missing operand".into());
        }
        self.pos += 1;
        Ok(s)
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.peek() == s {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn expect(&mut self, s: &str) -> Result<()> {
        if self.eat(s) {
            Ok(())
        } else {
            Err(format!("Expected {s}"))
        }
    }
    fn size(&self, ty: &str) -> u32 {
        match ty {
            "char" | "uint8_t" | "int8_t" => 1,
            "double" => 8,
            "short" | "int16_t" | "uint16_t" => 2,
            _ => self
                .ctx
                .image
                .and_then(|img| img.types.get(ty))
                .and_then(|v| v["byteSize"].as_u64())
                .unwrap_or(4) as u32,
        }
    }
    fn load(&mut self, addr: u32, ty: &str, size: u32) -> Result<Val> {
        if self.skip {
            return Ok(Val::default());
        }
        let kind = self
            .ctx
            .image
            .and_then(|i| i.types.get(ty))
            .and_then(|t| t["scalarKind"].as_str());
        let ty = match (kind, size) {
            (Some("float"), 8) => "double",
            (Some("float"), 4) => "float",
            (Some("int"), 1 | 2 | 4) => "int",
            _ => ty,
        };
        let len = match size {
            1 | 2 => size as usize,
            8 if ty.contains("double") => 8,
            _ => 4,
        };
        for (i, &(base, data)) in self.ctx.memory.iter().enumerate() {
            if let Some(buf) = addr
                .checked_sub(base)
                .and_then(|off| data.get(off as usize..))
                .and_then(|b| b.get(..len))
            {
                self.blocks_used = self.blocks_used.max(i + 1);
                if len == 8 {
                    return Ok(Val {
                        n: f64::from_le_bytes(buf.try_into().unwrap()),
                        ty: ty.into(),
                        size,
                        addr: Some(addr),
                    });
                }
                let mut bytes = [0; 4];
                bytes[..len].copy_from_slice(buf);
                return Ok(Val {
                    addr: Some(addr),
                    ..Val::raw(u32::from_le_bytes(bytes), ty, size)
                });
            }
        }
        self.ctx.missing.set(Some(addr));
        Err(format!("Memory unavailable at 0x{addr:08x}"))
    }
    fn atom(&mut self, depth: usize, address_only: bool) -> Result<Val> {
        let s = self.next()?;
        if s == "(" {
            let ty = self.peek();
            if matches!(
                ty,
                "int"
                    | "unsigned"
                    | "char"
                    | "short"
                    | "float"
                    | "double"
                    | "int8_t"
                    | "uint8_t"
                    | "int16_t"
                    | "uint16_t"
                    | "uint32_t"
                    | "int32_t"
            ) || self.ctx.image.is_some_and(|i| i.types.contains_key(ty))
            {
                self.next()?;
                let ptr = self.eat("*");
                self.expect(")")?;
                let v = self.expr(11, depth + 1)?;
                if ptr {
                    return Ok(Val {
                        ty: format!("{ty}*"),
                        ..Val::number(v.n)
                    });
                }
                if ty == "double" {
                    return Ok(Val {
                        ty: ty.into(),
                        n: v.n,
                        size: 8,
                        addr: None,
                    });
                }
                if ty == "float" {
                    return Ok(Val {
                        ty: ty.into(),
                        ..Val::number(v.n as f32 as f64)
                    });
                }
                let size = self.size(ty);
                let mask = match size {
                    1 => 255,
                    2 => 65535,
                    _ => u32::MAX,
                };
                return Ok(Val::raw(v.n as i64 as u32 & mask, ty, size));
            }
            let v = self.expr(0, depth + 1)?;
            self.expect(")")?;
            return Ok(v);
        }
        if matches!(s, "!" | "~" | "-" | "+" | "*" | "&") {
            let v = self.operand(11, depth + 1, s == "&")?;
            if self.skip {
                return Ok(Val::default());
            }
            return match s {
                "*" => {
                    let ty = v.ty.strip_suffix('*').unwrap_or("uint32_t");
                    self.load(v.bits(), ty, self.size(ty))
                }
                "&" => Ok(Val {
                    ty: format!("{}*", v.ty),
                    ..Val::number(v.addr.ok_or("No address")? as f64)
                }),
                "!" => Ok(Val::number((v.n == 0.) as u8 as f64)),
                "~" => Ok(Val::number((!v.bits()) as f64)),
                "-" => Ok(Val::number(-v.n)),
                _ => Ok(v),
            };
        }
        if self.skip {
            return Ok(Val::default());
        }
        if s.as_bytes()[0].is_ascii_digit() {
            let lower = s.to_ascii_lowercase();
            let raw = lower.trim_end_matches(['u', 'l']);
            let n = if let Some(hex) = raw.strip_prefix("0x") {
                u32::from_str_radix(hex, 16).ok().map(f64::from)
            } else if let Some(bin) = raw.strip_prefix("0b") {
                u32::from_str_radix(bin, 2).ok().map(f64::from)
            } else {
                raw.trim_end_matches('f').parse().ok()
            }
            .ok_or("Invalid literal")?;
            let mut v = Val::number(n);
            if raw.contains('.') {
                v.ty = "float".into()
            }
            return Ok(v);
        }
        if s.trim_start_matches('$').eq_ignore_ascii_case("hit") {
            return Ok(Val::number(self.ctx.hits as f64));
        }
        if let Some(reg) = register(s) {
            return Ok(Val::number(
                *self.ctx.regs.get(reg).ok_or("Unavailable register")? as f64,
            ));
        }
        if let Some(local) = self.ctx.stop.and_then(|stop| stop.local(s)) {
            let mut v = Val::raw(
                local["raw"].as_u64().ok_or("Local unavailable")? as u32,
                local["typeName"].as_str().unwrap_or_default(),
                local["byteSize"].as_u64().unwrap_or(4) as u32,
            );
            if let Some(high) = local["bitsHigh"].as_u64() {
                v.n = f64::from_bits((high << 32) | local["raw"].as_u64().unwrap_or(0));
                v.ty = "double".into();
            }
            v.addr = local["address"].as_u64().map(|a| a as u32);
            return Ok(v);
        }
        let (addr, ty, size) = self
            .ctx
            .image
            .and_then(|i| i.symbols.get(s))
            .ok_or_else(|| format!("Unknown symbol {s}"))?;
        if ty == "code"
            || self.peek() == "."
            || (self.peek() == "[" && !ty.ends_with('*'))
            || (address_only && !matches!(self.peek(), "[" | "->"))
        {
            return Ok(Val {
                addr: Some(*addr),
                ty: ty.clone(),
                size: *size,
                ..Val::number(*addr as f64)
            });
        }
        self.load(*addr, ty, *size)
    }
    fn expr(&mut self, min: u8, depth: usize) -> Result<Val> {
        self.operand(min, depth, false)
    }
    fn operand(&mut self, min: u8, depth: usize, address_only: bool) -> Result<Val> {
        if depth > 32 {
            return Err("Expression nesting limit".into());
        }
        let mut a = self.atom(depth, address_only)?;
        loop {
            let op = self.peek();
            if self.eat("[") {
                let idx = self.expr(0, depth + 1)?.bits();
                self.expect("]")?;
                if self.skip {
                    continue;
                }
                let (ty, stride) = if let Some((elem, count)) =
                    a.ty.strip_suffix(']').and_then(|s| s.rsplit_once('['))
                {
                    let count = count.parse::<u32>().map_err(|_| "Invalid array count")?;
                    if idx >= count || a.size % count != 0 {
                        return Err("Index outside array".into());
                    }
                    (elem, a.size / count)
                } else {
                    let ty = a.ty.trim_end_matches('*').trim();
                    (ty, self.size(ty))
                };
                let addr = if a.ty.ends_with('*') {
                    a.bits()
                } else {
                    a.addr.unwrap_or(a.bits())
                };
                a = self.load(
                    addr.checked_add(stride.checked_mul(idx).ok_or("Index overflow")?)
                        .ok_or("Address overflow")?,
                    ty,
                    stride,
                )?;
                continue;
            }
            if self.eat(".") || self.eat("->") {
                let name = self.next()?;
                if self.skip {
                    continue;
                }
                let base = if op == "->" {
                    a.bits()
                } else {
                    a.addr.ok_or("Missing struct address")?
                };
                let field = self
                    .ctx
                    .image
                    .and_then(|img| img.types.get(a.ty.trim_end_matches('*').trim()))
                    .and_then(|ty| ty["fields"].as_array())
                    .and_then(|f| f.iter().find(|v| v["name"] == name))
                    .ok_or("Unknown field")?;
                let addr = base
                    .checked_add(field["offset"].as_u64().ok_or("Invalid field")? as u32)
                    .ok_or("Address overflow")?;
                let ty = field["typeName"].as_str().unwrap_or_default();
                let size = field["byteSize"].as_u64().unwrap_or(4) as u32;
                // A record in the middle of a path supplies an address, not a scalar.
                // Only the final leaf needs evidence from target memory.
                a = if self.peek() == "." || (address_only && !matches!(self.peek(), "->" | "[")) {
                    Val {
                        addr: Some(addr),
                        ty: ty.into(),
                        size,
                        ..Val::number(addr as f64)
                    }
                } else {
                    self.load(addr, ty, size)?
                };
                continue;
            }
            let prec = match op {
                "||" => 1,
                "&&" => 2,
                "|" => 3,
                "^" => 4,
                "&" => 5,
                "==" | "!=" => 6,
                "<" | ">" | "<=" | ">=" => 7,
                "<<" | ">>" => 8,
                "+" | "-" => 9,
                "*" | "/" | "%" => 10,
                _ => break,
            };
            if prec < min {
                break;
            }
            self.pos += 1;
            let prior = self.skip;
            self.skip |= op == "&&" && a.n == 0. || op == "||" && a.n != 0.;
            let b = self.expr(prec + 1, depth + 1)?;
            self.skip = prior;
            if prior {
                continue;
            }
            let (x, y) = (a.n, b.n);
            let (u, v) = (a.bits(), b.bits());
            let boolean = |b: bool| b as u8 as f64;
            let float = a.ty == "float" || b.ty == "float";
            let n = match op {
                "||" => boolean(x != 0. || y != 0.),
                "&&" => boolean(x != 0. && y != 0.),
                "==" => boolean(x == y),
                "!=" => boolean(x != y),
                "<" => boolean(x < y),
                ">" => boolean(x > y),
                "<=" => boolean(x <= y),
                ">=" => boolean(x >= y),
                "&" => (u & v) as f64,
                "|" => (u | v) as f64,
                "^" => (u ^ v) as f64,
                "<<" => u.wrapping_shl(v) as f64,
                ">>" => u.wrapping_shr(v) as f64,
                "+" => x + y,
                "-" => x - y,
                "*" => x * y,
                "/" | "%" if y == 0. => return Err("Division by zero".into()),
                "/" => x / y,
                "%" => x % y,
                _ => unreachable!(),
            };
            a = Val::number(n);
            if float && prec >= 9 {
                a.ty = "float".into()
            }
        }
        Ok(a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn precedence_registers_casts_and_bounded_reads() {
        let mut regs = [0; 42];
        regs[2] = 0x200000;
        regs[32] = 0x1234;
        let data = [0xff, 0xff, 0, 0, 0, 0, 0x80, 0x3f];
        let mut image = Image::default();
        image
            .symbols
            .insert("counter".into(), (regs[2], "uint32_t".into(), 4));
        let ctx = Context {
            image: Some(&image),
            stop: None,
            regs: &regs,
            hits: 5,
            memory: vec![(regs[2], &data)],
            missing: Default::default(),
        };
        for (expr, n) in [
            ("$sp + 2 * 3", 0x200006),
            ("*(int16_t*)sp", -1),
            ("((float*)$sp)[1]", 1),
            ("$hit % 3 == 2 && pc == 0x1234", 1),
            ("(uint8_t)0x1ff", 255),
            ("0b11 << 4", 48),
            ("&counter", 0x200000),
            ("1 & counter", 1),
            ("0 && *0", 0),
            ("1 || 1/0", 1),
        ] {
            assert_eq!(
                ctx.eval(expr).unwrap()["value"].as_f64(),
                Some(n as f64),
                "{expr}"
            );
        }
        assert_eq!(ctx.missing.get(), None);
        assert_eq!(ctx.log("n={hit}, sp={$sp}").unwrap(), "n=5, sp=2097152");
        for expr in [
            "x32",
            "(*sp",
            "(1 + 2))",
            "1/0",
            "sp = 5",
            "*0x200005",
            "*0xf4001800",
        ] {
            assert!(ctx.eval(expr).is_err(), "{expr}")
        }
        let long = vec!["1"; 260].join(" + ");
        assert_eq!(ctx.eval(&long).unwrap()["value"].as_f64(), Some(260.0));
        assert!(ctx.eval(&"(".repeat(200)).is_err());
    }
    #[test]
    fn double_array_uses_full_stride_and_rejects_oob() {
        let mut img = Image::default();
        img.symbols
            .insert("samples".into(), (0x200000, "double[2]".into(), 16));
        let bytes = (1.0 + f64::EPSILON).to_le_bytes();
        let ctx = Context {
            image: Some(&img),
            stop: None,
            regs: &[],
            hits: 0,
            memory: vec![(0x200008, &bytes)],
            missing: Default::default(),
        };
        assert_eq!(ctx.eval_with_reads("1+2").unwrap().1, 0);
        let (item, reads) = ctx.eval_with_reads("samples[1]").unwrap();
        assert_eq!(reads, 1);
        assert_eq!(item["address"], 0x200008);
        assert_eq!(item["watchType"], "f64");
        assert_eq!(item["hex"], "0x3ff0000000000001");
        assert!(ctx.eval("samples[2]").is_err());
        assert_eq!(ctx.missing.get(), None);
    }
    #[test]
    fn typed_members_use_the_record_offset() {
        let mut img = Image::default();
        img.symbols
            .insert("item".into(), (0x200000, "Item".into(), 8));
        img.types.insert(
            "Item".into(),
            json!({"fields":[{"name":"x","byteSize":2,"offset":4,"typeName":"uint16_t"},
                {"name":"nested","byteSize":8,"offset":0,"typeName":"Inner"}]}),
        );
        img.types.insert(
            "Inner".into(),
            json!({"fields":[{"name":"leaf","byteSize":2,"offset":4,"typeName":"uint16_t"}]}),
        );
        let ctx = Context {
            image: Some(&img),
            stop: None,
            regs: &[],
            hits: 0,
            memory: vec![(0x200004, &[0x34, 0x12])],
            missing: Default::default(),
        };
        assert_eq!(
            ctx.eval("item.nested.leaf").unwrap()["value"].as_f64(),
            Some(4660.)
        );
        assert_eq!(ctx.eval("item.x").unwrap()["value"].as_f64(), Some(4660.));
        assert_eq!(
            ctx.eval("((Item*)0x200000)->x").unwrap()["address"],
            0x200004
        );
        assert_eq!(
            ctx.eval("&item.x").unwrap()["value"].as_f64(),
            Some(0x200004 as f64)
        );
    }
}
