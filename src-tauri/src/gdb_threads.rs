// SPDX-License-Identifier: BSD-3-Clause
//! Hardware RTOS contexts are valid for one halted hart and one stop only.
use super::{bytes_to_hex, rsp};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
pub struct Thread {
    pub id: u32,
    name: String,
    state: String,
    pc: Option<u32>,
    sp: Option<u32>,
    ra: Option<u32>,
    fp: Option<u32>,
    #[serde(default)]
    registers: Option<std::collections::HashMap<String, u32>>,
}

#[derive(Default, Clone)]
pub struct Threads {
    pub revision: u64,
    pub hart: u32,
    pub tasks: Vec<Thread>,
}

impl Threads {
    pub fn validate(&self) -> Result<(), String> {
        let mut ids = std::collections::HashSet::new();
        if self.tasks.len() > 4096
            || self.tasks.iter().any(|t| {
                t.id <= 1
                    || t.id == u32::MAX
                    || !ids.insert(t.id)
                    || t.name.len() > 512
                    || t.state.len() > 32
            })
            || self.tasks.iter().filter(|t| t.state == "Running").count() > 1
        {
            return Err("Invalid RTOS task snapshot".into());
        }
        Ok(())
    }
    // Reserve 1 for the physical hart if no running TCB was identified.
    pub fn active(&self) -> u32 {
        self.tasks
            .iter()
            .find(|t| t.state == "Running")
            .map_or(1, |t| t.id)
    }
    fn known(&self, id: u32) -> bool {
        id == self.active() || self.tasks.iter().any(|t| t.id == id)
    }
    pub fn can_run(&self, id: u32) -> bool {
        id == 0 || id == self.active()
    }
    pub fn query(
        &self,
        cmd: &str,
        selected: &mut u32,
        resume: &mut u32,
        cursor: &mut usize,
    ) -> Option<String> {
        let active = self.active();
        let error = || Some("E01".to_string());
        if cmd == "qC" {
            return Some(format!("QC{active:x}"));
        }
        if matches!(cmd, "qfThreadInfo" | "qsThreadInfo") {
            if cmd == "qfThreadInfo" {
                *cursor = 0;
            }
            let ids = std::iter::once(active)
                .chain(self.tasks.iter().map(|t| t.id).filter(|&id| id != active))
                .skip(*cursor)
                .take(400)
                .map(|id| format!("{id:x}"))
                .collect::<Vec<_>>();
            *cursor += ids.len();
            return Some(if ids.is_empty() {
                "l".into()
            } else {
                format!("m{}", ids.join(","))
            });
        }
        if let Some(s) = cmd.strip_prefix('T') {
            return Some(
                if rsp::number(s).is_some_and(|id| self.known(id)) {
                    "OK"
                } else {
                    "E01"
                }
                .into(),
            );
        }
        if let Some(s) = cmd.strip_prefix("qThreadExtraInfo,") {
            let Some(id) = rsp::number(s) else {
                return error();
            };
            let desc = match self.tasks.iter().find(|t| t.id == id) {
                Some(t) => format!("{} [{}] TCB=0x{:08X}", t.name, t.state, id),
                None if id == active => format!("Hart {}", self.hart),
                None => return error(),
            };
            return Some(bytes_to_hex(desc.as_bytes()));
        }
        if let Some(s) = cmd.strip_prefix("Hg").or_else(|| cmd.strip_prefix("Hc")) {
            let id = match s {
                "-1" | "0" => 0,
                _ => match rsp::number(s) {
                    Some(id) if self.known(id) => id,
                    _ => return error(),
                },
            };
            if cmd.starts_with("Hg") {
                *selected = id
            } else if self.can_run(id) {
                *resume = id
            } else {
                return error();
            }
            return Some("OK".into());
        }
        None
    }
    pub fn saved(&self, id: u32, index: Option<usize>) -> Option<String> {
        if self.can_run(id) {
            return None;
        }
        let Some(t) = self.tasks.iter().find(|t| t.id == id) else {
            return Some("E01".into());
        };
        let word = |i| {
            match i {
                0 => Some(0),
                1 => t.ra,
                8 => t.fp,
                2 => t.sp,
                32 => t.pc,
                _ => None,
            }
            .map_or_else(|| "xxxxxxxx".into(), |v| bytes_to_hex(&v.to_le_bytes()))
        };
        Some(match index {
            Some(i) => word(i),
            None => (0..33).map(word).collect(),
        })
    }

    /// Saved thread context in the 17 ARM Cortex-M register order.
    pub fn saved_arm(&self, id: u32, index: Option<usize>) -> Option<String> {
        if self.can_run(id) {
            return None;
        }
        let Some(t) = self.tasks.iter().find(|t| t.id == id) else {
            return Some("E01".into());
        };
        if index.is_some_and(|i| i >= 17) {
            return Some("E01".into());
        }
        let lookup = |name: &str| {
            t.registers.as_ref().and_then(|registers| {
                registers
                    .get(name)
                    .or_else(|| registers.get(&name.to_ascii_uppercase()))
                    .copied()
            })
        };
        let word = |i: usize| {
            match i {
                0..=12 => lookup(&format!("r{i}")),
                13 => t.sp,
                14 => t.ra,
                15 => t.pc.map(|pc| pc & !1),
                16 => lookup("xpsr").or(Some(0x0100_0000)),
                _ => None,
            }
            .map_or_else(|| "xxxxxxxx".into(), |v| bytes_to_hex(&v.to_le_bytes()))
        };
        Some(match index {
            Some(i) => word(i),
            None => (0..17).map(word).collect(),
        })
    }
}

#[test]
fn saved_thread_is_not_current_hart() {
    let mut t = Threads {tasks: serde_json::from_str(r#"[{"id":32,"name":"idle","state":"Blocked","pc":258,"sp":4096},{"id":48,"name":"main","state":"Running"}]"#).unwrap(), ..Default::default() };
    t.validate().unwrap();
    let (mut sel, mut run, mut pos) = (0, 0, 0);
    for (cmd, expected) in [
        ("qC", "QC30"),
        ("qfThreadInfo", "m30,20"),
        ("qsThreadInfo", "l"),
        ("Hg20", "OK"),
        ("Hc20", "E01"),
        ("Hg999", "E01"),
        ("T0", "E01"),
    ] {
        assert_eq!(
            t.query(cmd, &mut sel, &mut run, &mut pos).unwrap(),
            expected
        );
    }
    t.tasks.reverse();
    assert_eq!(t.saved(sel, Some(32)).unwrap(), "02010000");
    assert_eq!(t.saved(sel, Some(1)).unwrap(), "xxxxxxxx");
    assert_eq!(t.saved(sel, None).unwrap().len(), 264);
    assert_eq!(t.saved(sel, Some(2)).unwrap(), "00100000");
    t.tasks.push(t.tasks[0].clone());
    assert!(t.validate().is_err());
    t.tasks.clear();
    assert_eq!(t.saved(sel, None).unwrap(), "E01");
}

#[test]
fn saved_arm_thread_uses_cortex_m_register_order() {
    let t = Threads {
        tasks: serde_json::from_str(
            r#"[{"id":48,"name":"Worker","state":"Blocked","pc":512,"sp":4096,"ra":511,"registers":{"r0":273,"r4":274,"r12":281,"xpsr":16777216}}]"#,
        )
        .unwrap(),
        ..Default::default()
    };
    assert_eq!(t.saved_arm(48, Some(0)).unwrap(), "11010000");
    assert_eq!(t.saved_arm(48, Some(4)).unwrap(), "12010000");
    assert_eq!(t.saved_arm(48, Some(12)).unwrap(), "19010000");
    assert_eq!(t.saved_arm(48, Some(15)).unwrap(), "00020000");
    assert_eq!(t.saved_arm(48, Some(13)).unwrap(), "00100000");
    assert_eq!(t.saved_arm(48, Some(14)).unwrap(), "ff010000");
    assert_eq!(t.saved_arm(48, Some(16)).unwrap(), "00000001");
    assert_eq!(t.saved_arm(48, Some(17)).unwrap(), "E01");
    assert_eq!(t.saved_arm(48, None).unwrap().len(), 17 * 8);
    assert_eq!(t.saved_arm(1, None), None);
}
