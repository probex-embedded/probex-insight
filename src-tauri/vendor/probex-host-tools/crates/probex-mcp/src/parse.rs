// SPDX-License-Identifier: BSD-3-Clause

//! AI-agent-friendly number, byte-buffer, and output formatting helpers.
//!
//! LLMs frequently pass addresses as hex strings (`"0x20000000"`) or integers;
//! `parse_u64`/`parse_u32`/`parse_u16` handle both identically with clean error messages.

use serde_json::Value;

use crate::tools::ToolError;

pub fn parse_u64(val: &Value, field: &str) -> Result<u64, ToolError> {
    match val {
        Value::Number(n) => n.as_u64().ok_or_else(|| {
            ToolError::invalid_params(format!("field '{field}' must be an unsigned integer"))
        }),
        Value::String(s) => parse_u64_str(s, field),
        _ => Err(ToolError::invalid_params(format!(
            "field '{field}' must be an integer or hex string"
        ))),
    }
}

pub fn parse_u64_str(s: &str, field: &str) -> Result<u64, ToolError> {
    let trimmed = s.trim().replace('_', "");
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16).map_err(|_| {
            ToolError::invalid_params(format!("field '{field}' has invalid hex integer '{s}'"))
        })
    } else {
        trimmed.parse::<u64>().map_err(|_| {
            ToolError::invalid_params(format!("field '{field}' has invalid integer '{s}'"))
        })
    }
}

pub fn parse_u32(val: &Value, field: &str) -> Result<u32, ToolError> {
    let v = parse_u64(val, field)?;
    u32::try_from(v).map_err(|_| {
        ToolError::invalid_params(format!("field '{field}' value {v:#x} overflows u32"))
    })
}

pub fn parse_u16(val: &Value, field: &str) -> Result<u16, ToolError> {
    let v = parse_u64(val, field)?;
    u16::try_from(v).map_err(|_| {
        ToolError::invalid_params(format!("field '{field}' value {v:#x} overflows u16"))
    })
}

pub fn parse_u8(val: &Value, field: &str) -> Result<u8, ToolError> {
    let v = parse_u64(val, field)?;
    u8::try_from(v).map_err(|_| {
        ToolError::invalid_params(format!("field '{field}' value {v:#x} overflows u8"))
    })
}

pub fn opt_u64(args: &Value, key: &str) -> Result<Option<u64>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse_u64(v, key)?)),
    }
}

pub fn opt_u32(args: &Value, key: &str) -> Result<Option<u32>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse_u32(v, key)?)),
    }
}

pub fn opt_u16(args: &Value, key: &str) -> Result<Option<u16>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse_u16(v, key)?)),
    }
}

pub fn opt_u8(args: &Value, key: &str) -> Result<Option<u8>, ToolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse_u8(v, key)?)),
    }
}

pub fn req_u64(args: &Value, key: &str) -> Result<u64, ToolError> {
    let v = args
        .get(key)
        .ok_or_else(|| ToolError::invalid_params(format!("missing required field '{key}'")))?;
    parse_u64(v, key)
}

pub fn req_u32(args: &Value, key: &str) -> Result<u32, ToolError> {
    let v = args
        .get(key)
        .ok_or_else(|| ToolError::invalid_params(format!("missing required field '{key}'")))?;
    parse_u32(v, key)
}

pub fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, ToolError> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("missing required string '{key}'")))
}

pub fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

pub fn opt_bool(args: &Value, key: &str, default: bool) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(default)
}

/// Parse hex byte string, ignoring optional `0x` prefix, whitespace, commas, colons, underscores.
pub fn decode_hex(s: &str, field: &str) -> Result<Vec<u8>, ToolError> {
    let trimmed = s.trim();
    let stripped = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if stripped.len() % 2 == 0 {
        let mut out = Vec::with_capacity(stripped.len() / 2);
        for pair in stripped.as_bytes().chunks_exact(2) {
            let hi = hex_nibble(pair[0]);
            let lo = hex_nibble(pair[1]);
            if hi | lo > 15 {
                break;
            }
            out.push((hi << 4) | lo);
        }
        if out.len() == stripped.len() / 2 {
            return Ok(out);
        }
    }
    let mut digits = String::with_capacity(stripped.len());
    for ch in stripped.chars() {
        if matches!(ch, ' ' | '\t' | '\n' | '\r' | '_' | ':' | ',' | '-') {
            continue;
        }
        if !ch.is_ascii_hexdigit() {
            return Err(ToolError::invalid_params(format!(
                "field '{field}' contains non-hex character '{ch}'"
            )));
        }
        digits.push(ch);
    }
    if digits.len() % 2 != 0 {
        digits.insert(0, '0');
    }
    let mut out = Vec::with_capacity(digits.len() / 2);
    for pair in digits.as_bytes().chunks_exact(2) {
        let hi = hex_nibble(pair[0]);
        let lo = hex_nibble(pair[1]);
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 16,
    }
}

pub fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.extend_from_slice(&[HEX[(b >> 4) as usize], HEX[(b & 0x0f) as usize]]);
    }
    String::from_utf8(out).expect("hex digits are ASCII")
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod hex_tests {
    use super::{decode_hex, encode_hex};

    #[test]
    fn packed_and_formatted_hex_share_the_same_byte_encoding() {
        let bytes: Vec<_> = (0..=255).collect();
        assert_eq!(decode_hex(&encode_hex(&bytes), "hex").unwrap(), bytes);
        assert_eq!(
            decode_hex(" 0XAb:cd-4 ", "hex").unwrap(),
            [0x0a, 0xbc, 0xd4]
        );
        assert!(decode_hex("fffffg", "hex").is_err());
    }
}

/// Decode standard RFC 4648 base64 (ignores ASCII whitespace).
pub fn decode_base64(input: &str, field: &str) -> Result<Vec<u8>, ToolError> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err(ToolError::invalid_params(format!(
            "field '{field}' has invalid base64 length"
        )));
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for i in 0..4 {
            let b = chunk[i];
            if b == b'=' {
                pad += 1;
                vals[i] = 0;
            } else if pad > 0 {
                return Err(ToolError::invalid_params(format!(
                    "field '{field}' has invalid base64 padding"
                )));
            } else {
                vals[i] = match b {
                    b'A'..=b'Z' => b - b'A',
                    b'a'..=b'z' => b - b'a' + 26,
                    b'0'..=b'9' => b - b'0' + 52,
                    b'+' => 62,
                    b'/' => 63,
                    _ => {
                        return Err(ToolError::invalid_params(format!(
                            "field '{field}' contains invalid base64 byte '{}'",
                            b as char
                        )));
                    }
                };
            }
        }
        let combined = (u32::from(vals[0]) << 18)
            | (u32::from(vals[1]) << 12)
            | (u32::from(vals[2]) << 6)
            | u32::from(vals[3]);
        out.push((combined >> 16) as u8);
        if pad < 2 {
            out.push((combined >> 8) as u8);
        }
        if pad == 0 {
            out.push(combined as u8);
        }
    }
    Ok(out)
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        let n = (u32::from(b0) << 16) | (u32::from(b1) << 8) | u32::from(b2);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Format bytes into a canonical multi-line hex+ASCII view, truncated cleanly if oversized.
pub fn format_hexdump(base_addr: u64, bytes: &[u8], max_lines: usize) -> String {
    let mut lines = Vec::new();
    for (idx, chunk) in bytes.chunks(16).enumerate() {
        if idx >= max_lines {
            let omitted = bytes.len() - max_lines * 16;
            lines.push(format!("... ({omitted} more bytes omitted; pass output_file or format='base64' for full payload)"));
            break;
        }
        let addr = base_addr.wrapping_add((idx * 16) as u64);
        let mut hex = String::with_capacity(48);
        let mut ascii = String::with_capacity(16);
        for i in 0..16 {
            if i == 8 {
                hex.push(' ');
            }
            if let Some(&b) = chunk.get(i) {
                hex.push_str(&format!("{b:02x} "));
                ascii.push(if b.is_ascii_graphic() || b == b' ' {
                    b as char
                } else {
                    '.'
                });
            } else {
                hex.push_str("   ");
            }
        }
        lines.push(format!("0x{addr:08x}: {hex} |{ascii}|"));
    }
    lines.join("\n")
}

/// Format bytes as aligned little-endian 32-bit hex words.
pub fn format_words_le(bytes: &[u8], limit: usize) -> Vec<String> {
    bytes
        .chunks_exact(4)
        .take(limit)
        .map(|w| format!("0x{:08x}", u32::from_le_bytes(w.try_into().unwrap())))
        .collect()
}

/// Load inline binary bytes from `hex`, `base64`, or `utf8` payload fields.
/// Returns `Ok(None)` when none of those inline fields were supplied.
pub fn load_inline_payload_bytes(args: &Value) -> Result<Option<Vec<u8>>, ToolError> {
    if let Some(hex) = opt_str(args, "data_hex").or_else(|| opt_str(args, "hex")) {
        return decode_hex(hex, "data_hex").map(Some);
    }
    if let Some(b64) = opt_str(args, "data_base64").or_else(|| opt_str(args, "base64")) {
        return decode_base64(b64, "data_base64").map(Some);
    }
    if let Some(text) = opt_str(args, "text") {
        return Ok(Some(text.as_bytes().to_vec()));
    }
    Ok(None)
}
