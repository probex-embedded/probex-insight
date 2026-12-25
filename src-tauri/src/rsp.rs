// SPDX-License-Identifier: BSD-3-Clause
//! RSP framing. Check the transmitted bytes before any unescaping or command dispatch.
pub const LIMIT: usize = 4096;
pub const ARM_LIMIT: usize = 32768;

fn nibble(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|v| v as u8)
}

fn pair(a: u8, b: u8) -> Option<u8> {
    Some(nibble(a)? << 4 | nibble(b)?)
}

pub fn hex(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() & 1 != 0 {
        return None;
    }
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| pair(b[0], b[1]))
        .collect()
}

pub fn number(s: &str) -> Option<u32> {
    if !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(s, 16).ok()
}

// Each byte in an m reply consumes two hex characters.
pub fn read_span(meta: &str, limit: usize) -> Option<(u32, usize)> {
    span(meta, limit / 2)
}

fn span(meta: &str, max: usize) -> Option<(u32, usize)> {
    let (addr, len) = meta.split_once(',')?;
    let (addr, len) = (number(addr)?, number(len)?);
    if !(1..=max).contains(&(len as usize)) || addr.checked_add(len - 1).is_none() {
        return None;
    }
    Some((addr, len as usize))
}

pub fn write(packet: &[u8], limit: usize) -> Option<(u32, Vec<u8>)> {
    // PacketSize is the encoded RSP payload size, not the probe transfer limit.
    if packet.len() > limit {
        return None;
    }
    let split = packet.iter().position(|&b| b == b':')?;
    let (addr, len) = span(std::str::from_utf8(packet.get(1..split)?).ok()?, limit)?;
    let body = &packet[split + 1..];
    let data = match packet[0] {
        b'M' => hex(body)?,
        b'X' => unescape(body)?,
        _ => return None,
    };
    (data.len() == len).then_some((addr, data))
}

pub fn unescape(body: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(body.len());
    let mut iter = body.iter().copied();
    while let Some(byte) = iter.next() {
        out.push(if byte == b'}' {
            iter.next()? ^ 32
        } else {
            byte
        });
    }
    Some(out)
}

fn sum(bytes: &[u8]) -> u8 {
    bytes.iter().copied().fold(0, u8::wrapping_add)
}

#[derive(Debug, PartialEq)]
pub enum Event {
    Packet(Vec<u8>),
    Interrupt,
    Ack,
    Nack,
    Invalid,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Body,
    High,
    Low(u8),
    Discard,
}

pub struct Decoder {
    limit: usize,
    phase: Phase,
    data: Vec<u8>,
}
impl Decoder {
    pub fn new(limit: usize) -> Self {
        Self {
            phase: Phase::Idle,
            data: Vec::new(),
            limit,
        }
    }
    pub fn push(&mut self, byte: u8) -> Option<Event> {
        use Phase::*;
        if byte == b'$' {
            self.data.clear();
            self.phase = Body;
            return None;
        }
        match self.phase {
            Idle => {
                return match byte {
                    3 => Some(Event::Interrupt),
                    b'+' => Some(Event::Ack),
                    b'-' => Some(Event::Nack),
                    _ => None,
                }
            }
            Discard => {}
            Body if byte == b'#' => self.phase = High,
            Body if self.data.len() == self.limit => {
                self.phase = Discard;
                self.data.clear();
                return Some(Event::Invalid);
            }
            Body => self.data.push(byte),
            High => self.phase = Low(byte),
            Low(hi) => {
                self.phase = Idle;
                return Some(if pair(hi, byte) == Some(sum(&self.data)) {
                    Event::Packet(std::mem::take(&mut self.data))
                } else {
                    Event::Invalid
                });
            }
        }
        None
    }
}

#[derive(Default)]
pub struct Replies {
    pub no_ack: bool,
    pub pending: Option<String>,
}
impl Replies {
    pub fn frame(&mut self, body: &str) -> String {
        let frame = format!("${body}#{:02x}", sum(body.as_bytes()));
        self.pending = (!self.no_ack).then(|| frame.clone());
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(bytes: &[u8]) -> Vec<Event> {
        let mut d = Decoder::new(LIMIT);
        bytes.iter().filter_map(|&b| d.push(b)).collect()
    }
    #[test]
    fn checksum_resync_and_interrupt_boundaries() {
        assert_eq!(
            parse(b"+$g#00-$g#67\x03"),
            [
                Event::Ack,
                Event::Invalid,
                Event::Nack,
                Event::Packet(vec![b'g']),
                Event::Interrupt
            ]
        );
        assert_eq!(parse(b"$\x03#03"), [Event::Packet(vec![3])]);
        let mut over = vec![b'$'];
        over.extend(vec![b'g'; LIMIT + 1]);
        over.extend_from_slice(b"\x03$g#67");
        assert_eq!(parse(&over), [Event::Invalid, Event::Packet(vec![b'g'])]);
    }
    #[test]
    fn memory_packets_fit_advertised_size() {
        assert_eq!(
            read_span("20000000,4000", ARM_LIMIT),
            Some((0x20000000, 16384))
        );
        assert_eq!(read_span("20000000,4001", ARM_LIMIT), None);
        assert_eq!(read_span("20000000,4000", LIMIT), None);
        assert_eq!(read_span("800ff000,800", LIMIT), Some((0x800ff000, 2048)));
        assert_eq!(read_span("fffff800,800", LIMIT), Some((0xfffff800, 2048)));
        for bad in ["0,0", "0,801", "fffff801,800", "0,ffffffff"] {
            assert_eq!(read_span(bad, LIMIT), None);
        }
        let mut packet = b"X0,ff9:".to_vec();
        packet.resize(LIMIT, 0);
        assert_eq!(write(&packet, LIMIT), Some((0, vec![0; LIMIT - 7])));
        packet.push(0);
        packet[5] = b'a';
        assert_eq!(write(&packet, LIMIT), None);
    }
    #[test]
    fn writes_require_exact_counts_and_valid_bytes() {
        assert_eq!(write(b"M123,2:0aFF", LIMIT), Some((0x123, vec![10, 255])));
        assert_eq!(
            write(b"X123,2:}\x03\x03", LIMIT),
            Some((0x123, vec![35, 3]))
        );
        for bad in [
            "M1,1:中",
            "M1,1:0",
            "M1,1:gg",
            "M1,2:00",
            "Mffffffff,2:1122",
            "M,1:55",
            "X0,1:}",
        ] {
            assert_eq!(write(bad.as_bytes(), LIMIT), None);
        }
    }
    #[test]
    fn negative_ack_reuses_reply_without_reexecuting() {
        let mut r = Replies::default();
        assert_eq!(r.frame("OK"), "$OK#9a");
        assert_eq!(r.pending.as_deref(), Some("$OK#9a"));
        r.no_ack = true;
        r.frame("OK");
        assert!(r.pending.is_none());
    }
}
