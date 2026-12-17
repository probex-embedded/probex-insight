// SPDX-License-Identifier: BSD-3-Clause

//! The target description, rendered.
//!
//! **Rendered, not defined.** `CONTRACTS.md` §4 is blunt about it: the daemon's
//! `TargetDescription` is the only register definition, and this component
//! turns it into `target.xml` for GDB. A table kept here as well would be a
//! second definition, and the way two definitions disagree shows up as a name
//! in GDB that does not match - which reads as a GDB bug and is not one. The
//! component this replaces had such a table; it was data-driven and validated
//! itself, and none of that helps if the data is wrong.
//!
//! **The pc's number is looked up by name.** It is 32 today and would still be
//! 32 tomorrow, which is exactly the kind of fact that gets written down as a
//! literal and then becomes a second place where the answer lives.

use std::collections::HashMap;

use probex_proto::{RegisterDescription, TargetDescription};

/// A description, indexed for the lookups a connection needs.
pub struct Registers {
    ordered: Vec<RegisterDescription>,
    by_regnum: HashMap<u32, usize>,
    pc_regnum: u32,
    xlen_bytes: u8,
}

impl Registers {
    /// Build the index, or say why the description cannot be used.
    ///
    /// The constraints are `CONTRACTS.md` §4's, and they are checked here
    /// rather than assumed because a `target.xml` GDB rejects produces a
    /// connection that fails in a way nobody can read.
    pub fn new(description: &TargetDescription) -> Result<Self, String> {
        if description.registers.is_empty() {
            return Err("the target description has no registers".to_string());
        }

        let mut by_regnum = HashMap::with_capacity(description.registers.len());
        let mut previous = None;
        for (index, register) in description.registers.iter().enumerate() {
            if let Some(previous) = previous {
                if register.regnum <= previous {
                    return Err(format!(
                        "register `{}` is number {} after {}, and §4 requires strictly increasing",
                        register.name, register.regnum, previous
                    ));
                }
            }
            previous = Some(register.regnum);
            if register.name.is_empty() {
                return Err(format!("register {} has no name", register.regnum));
            }
            by_regnum.insert(register.regnum, index);
        }

        let pc_regnum = description
            .registers
            .iter()
            .find(|register| register.name == "pc")
            .map(|register| register.regnum)
            .ok_or("the target description has no `pc`")?;

        Ok(Registers {
            ordered: description.registers.clone(),
            by_regnum,
            pc_regnum,
            xlen_bytes: description.xlen / 8,
        })
    }

    /// Expedite the same halt's general registers in the T packet. Explicit
    /// p/g requests still perform live reads after any debugger writes.
    pub(crate) fn append_stop_registers(
        &self,
        reply: &mut String,
        pc: Option<u64>,
        regs: [u32; 8],
    ) {
        use std::fmt::Write;
        if self.xlen_bytes != 4 || pc != Some(u64::from(regs[0])) || regs[0] == 0 {
            return;
        }
        for register in &self.ordered {
            if register.bitsize != 32 {
                continue;
            }
            let value = match register.name.as_str() {
                "sp" | "x2" => regs[1],
                "ra" | "x1" => regs[2],
                "s0" | "fp" | "x8" => regs[3],
                "a0" | "x10" => regs[4],
                "a1" | "x11" => regs[5],
                _ => continue,
            };
            write!(reply, "{:x}:{:08x};", register.regnum, value.swap_bytes()).unwrap();
        }
    }

    /// The number RSP will use for the pc, **from the description**.
    #[must_use]
    pub fn pc_regnum(&self) -> u32 {
        self.pc_regnum
    }

    /// XLEN in bytes, which is how wide a register's value is on the wire.
    #[must_use]
    pub fn xlen_bytes(&self) -> u8 {
        self.xlen_bytes
    }

    /// The name behind an RSP register number.
    #[must_use]
    pub fn name_of(&self, regnum: u32) -> Option<&str> {
        self.by_regnum
            .get(&regnum)
            .map(|index| self.ordered[*index].name.as_str())
    }

    /// The description of one register.
    #[must_use]
    pub fn description_of(&self, regnum: u32) -> Option<&RegisterDescription> {
        self.by_regnum
            .get(&regnum)
            .map(|index| &self.ordered[*index])
    }

    /// The registers `g` covers: numbers `0..` with no gaps.
    ///
    /// **The run, not the whole table.** GDB's `g` is "every register from 0
    /// until the first gap", so a CSR inside that run would be fetched on every
    /// single register dump - and the description leaves a gap at 65 for
    /// exactly this reason.
    #[must_use]
    pub fn general_run(&self) -> Vec<&RegisterDescription> {
        let mut run = Vec::new();
        for (index, register) in self.ordered.iter().enumerate() {
            if register.regnum as usize != index {
                break;
            }
            run.push(register);
        }
        run
    }

    /// The `target.xml` GDB is handed.
    #[must_use]
    pub fn target_xml(&self, description: &TargetDescription) -> String {
        let mut xml = String::from(
            "<?xml version=\"1.0\"?>\n<!DOCTYPE target SYSTEM \"gdb-target.dtd\">\n<target>\n",
        );
        // The one RISC-V literal this component is allowed. See the module doc
        // of `wire`: everything else about the target comes from the daemon.
        xml.push_str(&format!(
            "  <architecture>riscv:rv{}</architecture>\n",
            description.xlen
        ));

        // Grouped by feature, preserving the order the daemon published - which
        // §4 requires to be increasing by regnum, and which groups the
        // consecutive run together.
        let mut features: Vec<&str> = Vec::new();
        for register in &self.ordered {
            if !features.contains(&register.feature.as_str()) {
                features.push(&register.feature);
            }
        }

        for feature in features {
            xml.push_str(&format!("  <feature name=\"{}\">\n", xml_escape(feature)));
            for register in self.ordered.iter().filter(|r| r.feature == feature) {
                xml.push_str(&format!(
                    "    <reg name=\"{}\" bitsize=\"{}\" regnum=\"{}\" group=\"{}\"",
                    xml_escape(&register.name),
                    register.bitsize,
                    register.regnum,
                    xml_escape(&register.group),
                ));
                if !register.writable {
                    // A read-only register that GDB thinks it can write leads to
                    // a write that is discarded, and a user who believes it took.
                    xml.push_str(" save-restore=\"no\"");
                }
                if let Some(hint) = &register.type_hint {
                    xml.push_str(&format!(" type=\"{}\"", xml_escape(hint)));
                }
                xml.push_str("/>\n");
            }
            xml.push_str("  </feature>\n");
        }

        xml.push_str("</target>\n");
        xml
    }
}

/// One chunk of a `qXfer` read, in the `m`/`l` form.
///
/// `m` means "there is more", `l` means "that was the end". Returning `l` when
/// there is more, or `m` when there is not, leaves GDB waiting for a chunk that
/// never comes or stopping early with half a document.
#[must_use]
pub fn read_chunk(document: &str, offset: usize, length: usize) -> String {
    let bytes = document.as_bytes();
    if offset >= bytes.len() {
        // An offset past the end is an empty *last* chunk, not an error: GDB
        // probes with the offset it last reached.
        return "l".to_string();
    }
    let end = (offset + length).min(bytes.len());
    let chunk = String::from_utf8_lossy(&bytes[offset..end]).into_owned();
    if end == bytes.len() {
        format!("l{chunk}")
    } else {
        format!("m{chunk}")
    }
}

/// Escape the five characters that cannot appear bare in an attribute.
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::RegisterDescription;

    fn description() -> TargetDescription {
        TargetDescription {
            xlen: 32,
            registers: vec![
                RegisterDescription {
                    name: "zero".to_string(),
                    regnum: 0,
                    bitsize: 32,
                    feature: "org.gnu.gdb.riscv.cpu".to_string(),
                    group: "general".to_string(),
                    writable: false,
                    type_hint: Some("int".to_string()),
                },
                RegisterDescription {
                    name: "pc".to_string(),
                    regnum: 32,
                    bitsize: 32,
                    feature: "org.gnu.gdb.riscv.cpu".to_string(),
                    group: "general".to_string(),
                    writable: true,
                    type_hint: Some("code_ptr".to_string()),
                },
                RegisterDescription {
                    name: "mstatus".to_string(),
                    regnum: 833,
                    bitsize: 32,
                    feature: "org.gnu.gdb.riscv.csr".to_string(),
                    group: "csr".to_string(),
                    writable: true,
                    type_hint: None,
                },
            ],
            dm: None,
        }
    }

    #[test]
    fn the_pc_number_comes_from_the_description() {
        let registers = Registers::new(&description()).unwrap();
        assert_eq!(registers.pc_regnum(), 32);
        assert_eq!(registers.name_of(32), Some("pc"));
        assert_eq!(registers.name_of(833), Some("mstatus"));
    }

    #[test]
    fn a_gap_ends_the_general_run() {
        let registers = Registers::new(&description()).unwrap();
        // 0, 32, 833: the run stops at 1, which has no register.
        let run = registers.general_run();
        assert_eq!(run.len(), 1);
        assert_eq!(run[0].name, "zero");
    }

    #[test]
    fn a_description_out_of_order_is_refused_rather_than_rendered() {
        let mut broken = description();
        broken.registers[1].regnum = 0;
        assert!(Registers::new(&broken).is_err());
    }

    #[test]
    fn a_description_without_a_pc_is_refused() {
        let mut broken = description();
        broken.registers.retain(|register| register.name != "pc");
        assert!(Registers::new(&broken).is_err());
    }

    #[test]
    fn a_read_only_register_is_told_to_gdb() {
        let registers = Registers::new(&description()).unwrap();
        let xml = registers.target_xml(&description());
        assert!(
            xml.contains("<architecture>riscv:rv32</architecture>"),
            "{xml}"
        );
        assert!(xml.contains("name=\"zero\" bitsize=\"32\" regnum=\"0\" group=\"general\" save-restore=\"no\" type=\"int\""), "{xml}");
        // `pc` is writable, so it must *not* carry it.
        assert!(!xml
            .contains("name=\"pc\" bitsize=\"32\" regnum=\"32\" group=\"general\" save-restore"));
        assert_eq!(xml.matches("<feature").count(), 2);
    }

    #[test]
    fn a_chunk_says_whether_more_follows() {
        let document = "abcdef";
        assert_eq!(read_chunk(document, 0, 3), "mabc");
        assert_eq!(read_chunk(document, 3, 3), "ldef");
        // Past the end is an empty *last* chunk.
        assert_eq!(read_chunk(document, 6, 3), "l");
        assert_eq!(read_chunk(document, 9, 3), "l");
    }

    #[test]
    fn expedited_register_numbers_follow_xml_and_only_match_the_same_pc() {
        let mut desc = description();
        for (regnum, name) in [(1, "ra"), (4, "sp"), (8, "x8"), (10, "a0"), (11, "a1")] {
            let mut item = desc.registers[0].clone();
            item.name = name.into();
            item.regnum = regnum;
            desc.registers.push(item);
        }
        desc.registers.sort_by_key(|r| r.regnum);
        let regs = Registers::new(&desc).unwrap();
        let values = [0x1100, 0x12345678, 0x1234, 0x42, 0x11, 0, 0x80, 0x1800];
        let mut reply = String::from("T05thread:2;20:00110000;");
        regs.append_stop_registers(&mut reply, Some(0x1000), values);
        assert_eq!(reply, "T05thread:2;20:00110000;");
        regs.append_stop_registers(&mut reply, Some(0x1100), values);
        assert_eq!(
            reply,
            "T05thread:2;20:00110000;1:34120000;4:78563412;8:42000000;a:11000000;b:00000000;"
        );
    }
}
