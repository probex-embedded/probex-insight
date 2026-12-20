// SPDX-License-Identifier: BSD-3-Clause

use std::{thread, time::Duration};

use super::xvc::Jtag;

pub(super) const CLOCK_HZ: u32 = 100_000;
const ERASE_TCK: u32 = 50_003;
const UFM_WORDS: usize = 512;

pub(super) struct Profile {
    boundary_bits: u16,
    address_bits: u16,
    signature_address: u16,
    feature_address: u16,
    signature: [u16; 5],
    cfm_words: usize,
}

impl Profile {
    pub(super) fn for_part(part: &str) -> Result<Self, String> {
        let (boundary_bits, address_bits, signature_address, feature_address, tag, tail, cfm_words) =
            match part {
                "EPM240" => (240, 13, 0x89, 0x11, 0x0c2c, 0, 3328),
                "EPM570" => (480, 14, 0x111, 0x21, 0x0c2c, 0, 6912),
                "5M240Z" => (240, 13, 0x89, 0x11, 0x8c0c, 0x00c0, 3328),
                _ => return Err(format!("No single-device Quartus ISP profile for {part}")),
            };
        Ok(Self {
            boundary_bits,
            address_bits,
            signature_address,
            feature_address,
            signature: [0x8232, 0x2aa2, 0x4a82, tag, tail],
            cfm_words,
        })
    }

    /// Check the single-device Quartus Program and Verify export before the
    /// backend can erase anything. The SVF player executes the original file.
    pub(super) fn validate(&self, bytes: &[u8]) -> Result<usize, String> {
        let text = std::str::from_utf8(bytes).map_err(|_| "Quartus SVF must be text")?;
        let mut source = String::new();
        for line in text.lines() {
            let line = line.split_once('!').map_or(line, |(code, _)| code);
            source.push_str(line.split_once("//").map_or(line, |(code, _)| code));
            source.push(' ');
        }
        source.make_ascii_uppercase();
        if !source.trim_end().ends_with(';') {
            return Err("Quartus ISP SVF must end with a complete command".into());
        }
        let mut svf = Vector {
            commands: source.split_terminator(';'),
            index: 0,
        };
        let freq = svf.next()?;
        let mut fields = freq.split_ascii_whitespace();
        if fields.next() != Some("FREQUENCY")
            || fields.next().and_then(|value| value.parse::<f64>().ok())
                != Some(f64::from(CLOCK_HZ))
            || fields.next() != Some("HZ")
            || fields.next().is_some()
        {
            return Err("Export the single-device Quartus ISP SVF at 100 kHz".into());
        }

        svf.expect("TRST ABSENT")?;
        svf.expect("ENDDR IDLE")?;
        svf.expect("ENDIR IRPAUSE")?;
        svf.expect("STATE IDLE")?;
        svf.instruction(0x005, 4)?;
        let preload = svf.scan("SDR", self.boundary_bits)?;
        if preload.tdi.len() != usize::from(self.boundary_bits / 4)
            || !preload.tdi.bytes().all(|byte| byte == b'F')
            || preload.tdo.is_some()
            || preload.mask.is_some()
        {
            return Err(svf.error("Invalid MAX CPLD boundary preload"));
        }
        svf.instruction(0x3ff, 103)?;
        svf.instruction(0x2cc, 103)?;
        let mut mask = 0;
        self.seek(&mut svf, self.signature_address, 0x205, 4)?;
        for word in self.signature {
            svf.verify_word(word, &mut mask)?;
        }
        for address in [self.feature_address, 1, 0] {
            self.seek(&mut svf, address, 0x2f2, ERASE_TCK)?;
        }

        let mut words = Vec::with_capacity(self.cfm_words + UFM_WORDS);
        for (address, count) in [(0, self.cfm_words), (1, UFM_WORDS)] {
            self.seek(&mut svf, address, 0x2f4, 4)?;
            for _ in 0..count {
                words.push(svf.program_word()?);
            }
        }
        for (address, expected) in [(0, &words[..self.cfm_words]), (1, &words[self.cfm_words..])] {
            self.seek(&mut svf, address, 0x205, 4)?;
            for &word in expected {
                svf.verify_word(word, &mut mask)?;
            }
        }

        // Quartus writes up to four configuration completion words after the
        // CFM/UFM comparisons. Preserve them and the ISP exit in the replay.
        self.seek(&mut svf, 0, 0x2f4, 4)?;
        for _ in 0..4 {
            if svf.peek_instruction(0x201) {
                break;
            }
            svf.program_word()?;
        }
        svf.instruction(0x201, 103)?;
        svf.instruction(0x3ff, 100)?;
        svf.expect("STATE IDLE")?;
        if svf.commands.any(|command| !command.trim().is_empty()) {
            return Err("Unexpected data after the MAX CPLD ISP exit".into());
        }
        Ok(words.len() * 2)
    }

    fn seek(
        &self,
        svf: &mut Vector<'_>,
        address: u16,
        opcode: u16,
        ticks: u32,
    ) -> Result<(), String> {
        svf.instruction(0x203, 4)?;
        let scan = svf.scan("SDR", self.address_bits)?;
        if scan.unchecked_word() != Some(address) {
            return Err(svf.error("Unexpected MAX CPLD ISP address"));
        }
        svf.instruction(opcode, ticks)
    }

    pub(super) fn check_device(&self, jtag: &mut Jtag) -> Result<(), String> {
        let signature = (|| {
            reset_idle(jtag)?;
            assign_ir(jtag, 0x005, 4)?;
            data_scan(jtag, self.boundary_bits, &[0xff; 60])?;
            assign_ir(jtag, 0x3ff, 103)?;
            assign_ir(jtag, 0x2cc, 103)?;
            assign_ir(jtag, 0x203, 4)?;
            data_scan(
                jtag,
                self.address_bits,
                &self.signature_address.to_le_bytes(),
            )?;
            assign_ir(jtag, 0x205, 4)?;
            let mut actual = [0; 5];
            for word in &mut actual {
                let bytes = data_scan(jtag, 16, &[0xff; 2])?;
                *word =
                    u16::from_le_bytes(bytes.try_into().map_err(|_| "Short MAX CPLD signature")?);
            }
            if actual != self.signature {
                return Err(format!(
                    "MAX CPLD silicon signature mismatch: {actual:04x?}"
                ));
            }
            Ok(())
        })();
        finish(signature, exit_isp(jtag))
    }
}

pub(super) fn finish_replay(jtag: &mut Jtag, result: Result<(), String>) -> Result<(), String> {
    if result.is_ok() {
        return result;
    }
    // A stopped SVF may have begun an erase. Allow its full minimum time
    // before forcing a known TAP state and issuing ISC_DISABLE.
    let wait_ms = (u64::from(ERASE_TCK) * 1000).div_ceil(u64::from(CLOCK_HZ));
    thread::sleep(Duration::from_millis(wait_ms));
    finish(result, exit_isp(jtag))
}

fn finish(result: Result<(), String>, cleanup: Result<(), String>) -> Result<(), String> {
    match (result, cleanup) {
        (Err(program), Err(exit)) => Err(format!("{program}. ISP exit failed: {exit}")),
        (result, cleanup) => result.and(cleanup),
    }
}

fn exit_isp(jtag: &mut Jtag) -> Result<(), String> {
    reset_idle(jtag)?;
    assign_ir(jtag, 0x201, 103)?;
    assign_ir(jtag, 0x3ff, 100)?;
    reset_idle(jtag)
}

fn reset_idle(jtag: &mut Jtag) -> Result<(), String> {
    jtag.shift(6, &[0x1f], &[0]).map(|_| ())
}

fn assign_ir(jtag: &mut Jtag, instruction: u16, wait: u32) -> Result<(), String> {
    jtag.shift(4, &[3], &[0])?; // Idle to Shift-IR.
    let captured = shift_to_idle(jtag, 10, &instruction.to_le_bytes())?;
    if captured.first().is_none_or(|byte| byte & 3 != 1) {
        return Err("MAX CPLD IR capture did not report 01".into());
    }
    let levels = [0; 13];
    jtag.shift(wait, &levels, &levels).map(|_| ())
}

fn data_scan(jtag: &mut Jtag, bits: u16, data: &[u8]) -> Result<Vec<u8>, String> {
    jtag.shift(3, &[1], &[0])?; // Idle to Shift-DR.
    shift_to_idle(jtag, bits, data)
}

fn shift_to_idle(jtag: &mut Jtag, bits: u16, data: &[u8]) -> Result<Vec<u8>, String> {
    let mut tms = [0; 60];
    let bits = usize::from(bits);
    let bytes = bits.div_ceil(8);
    tms[(bits - 1) / 8] = 1 << ((bits - 1) % 8);
    let captured = jtag.shift(bits as u32, &tms[..bytes], &data[..bytes])?;
    jtag.shift(2, &[1], &[0])?; // Exit1, Update, Idle.
    Ok(captured)
}

struct Vector<'a> {
    commands: std::str::SplitTerminator<'a, char>,
    index: usize,
}

impl<'a> Vector<'a> {
    fn error(&self, message: &str) -> String {
        format!("Quartus SVF command {}: {message}", self.index)
    }

    fn next(&mut self) -> Result<&'a str, String> {
        self.index += 1;
        self.commands
            .next()
            .ok_or_else(|| self.error("Incomplete ISP sequence"))
    }

    fn expect(&mut self, command: &str) -> Result<(), String> {
        if self
            .next()?
            .split_ascii_whitespace()
            .eq(command.split_ascii_whitespace())
        {
            Ok(())
        } else {
            Err(self.error(&format!("Expected {command}")))
        }
    }

    fn scan(&mut self, kind: &str, bits: u16) -> Result<Scan<'a>, String> {
        let text = self.next()?.trim();
        let (opcode, rest) = word(text).ok_or_else(|| self.error("Expected a scan"))?;
        let (width, rest) = word(rest).ok_or_else(|| self.error("Missing scan width"))?;
        let scan = Scan::parse(rest).filter(|scan| scan.tdi.len() <= usize::from(bits.div_ceil(4)));
        if opcode == kind && width.parse() == Ok(bits) {
            return scan.ok_or_else(|| self.error("Invalid scan fields"));
        }
        Err(self.error(&format!("Expected {kind} {bits}")))
    }

    fn instruction(&mut self, opcode: u16, ticks: u32) -> Result<(), String> {
        if self.scan("SIR", 10)?.unchecked_word() != Some(opcode) {
            return Err(self.error(&format!("Expected ISP instruction {opcode:#05x}")));
        }
        self.runtest(ticks)
    }

    fn peek_instruction(&self, opcode: u16) -> bool {
        let mut cursor = Self {
            commands: self.commands.clone(),
            index: self.index,
        };
        cursor.scan("SIR", 10).ok().and_then(Scan::unchecked_word) == Some(opcode)
    }

    fn runtest(&mut self, minimum: u32) -> Result<(), String> {
        let command = self.next()?.split_ascii_whitespace().collect::<Vec<_>>();
        let ticks = match command.as_slice() {
            ["RUNTEST", ticks, "TCK"] | ["RUNTEST", "IDLE", ticks, "TCK", "ENDSTATE", "IDLE"] => {
                ticks.parse::<u32>().ok()
            }
            _ => None,
        };
        if ticks.is_some_and(|count| count >= minimum) {
            Ok(())
        } else {
            Err(self.error(&format!("Expected at least {minimum} idle TCK cycles")))
        }
    }

    fn program_word(&mut self) -> Result<u16, String> {
        let word = self
            .scan("SDR", 16)?
            .unchecked_word()
            .ok_or_else(|| self.error("Expected an ISP programming word"))?;
        self.runtest(10)?;
        Ok(word)
    }

    fn verify_word(&mut self, value: u16, mask: &mut u16) -> Result<(), String> {
        let scan = self.scan("SDR", 16)?;
        if let Some(field) = scan.mask {
            *mask = hex_word(field).ok_or_else(|| self.error("Invalid verify mask"))?;
        }
        if *mask != u16::MAX || scan.tdo.and_then(hex_word) != Some(value) {
            return Err(self
                .error("Expected a full TDO comparison for the written word or device signature"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct Scan<'a> {
    tdi: &'a str,
    tdo: Option<&'a str>,
    mask: Option<&'a str>,
}

impl<'a> Scan<'a> {
    fn parse(text: &'a str) -> Option<Self> {
        let (tdi, rest) = hex_field(text, "TDI")?;
        if rest.is_empty() {
            return Some(Self {
                tdi,
                tdo: None,
                mask: None,
            });
        }
        let (tdo, rest) = hex_field(rest, "TDO")?;
        let mask = if rest.is_empty() {
            None
        } else {
            let (mask, rest) = hex_field(rest, "MASK")?;
            if !rest.is_empty() {
                return None;
            }
            Some(mask)
        };
        Some(Self {
            tdi,
            tdo: Some(tdo),
            mask,
        })
    }

    fn unchecked_word(self) -> Option<u16> {
        if self.tdo.is_some() || self.mask.is_some() {
            return None;
        }
        hex_word(self.tdi)
    }
}

fn word(text: &str) -> Option<(&str, &str)> {
    let end = text.find(char::is_whitespace)?;
    Some((&text[..end], text[end..].trim_start()))
}

fn hex_field<'a>(text: &'a str, name: &str) -> Option<(&'a str, &'a str)> {
    let (value, rest) = text
        .strip_prefix(name)?
        .trim_start()
        .strip_prefix('(')?
        .split_once(')')?;
    let value = value.trim();
    (!value.is_empty() && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some((value, rest.trim_start()))
}

fn hex_word(value: &str) -> Option<u16> {
    (value.len() <= 4)
        .then(|| u16::from_str_radix(value, 16).ok())
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::Profile;
    use std::path::PathBuf;

    #[test]
    #[ignore = "requires the original PiStorm Quartus SVFs in PROBEX_PISTORM_RTL"]
    fn original_quartus_exports_cover_cfm_and_ufm() {
        let root = PathBuf::from(std::env::var_os("PROBEX_PISTORM_RTL").unwrap());
        for (part, filename, checked_bytes) in [
            ("EPM240", "EPM240_bitstream.svf", 7680),
            ("EPM570", "bitstream.svf", 14848),
            ("5M240Z", "maxv_bitstream.svf", 7680),
        ] {
            let bytes = std::fs::read(root.join(filename)).unwrap();
            let profile = Profile::for_part(part).unwrap();
            assert_eq!(profile.validate(&bytes), Ok(checked_bytes), "{part}");
        }
    }
}
