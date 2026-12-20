// SPDX-License-Identifier: BSD-3-Clause

//! PXD1 full-duplex local IPC framing.

use std::io::{self, Read, Write};

pub const PXD1_MAGIC: [u8; 4] = *b"PXD1";
pub const PXD1_VERSION: u16 = 1;
pub const PXD1_HEADER_LEN: usize = 20;
pub const PXD1_MAX_JSON: usize = 4 * 1024 * 1024;
pub const PXD1_MAX_BINARY: usize = 16 * 1024 * 1024;

pub const FLAG_TELEMETRY: u8 = 1 << 0;
pub const FLAG_NON_RETRYABLE_EXACT: u8 = 1 << 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum MessageKind {
    Hello = 1,
    HelloAck = 2,
    Request = 3,
    Response = 4,
    Event = 5,
    TelemetryBatch = 6,
    Cancel = 7,
    Ping = 8,
    Pong = 9,
}

impl TryFrom<u8> for MessageKind {
    type Error = io::Error;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Hello),
            2 => Ok(Self::HelloAck),
            3 => Ok(Self::Request),
            4 => Ok(Self::Response),
            5 => Ok(Self::Event),
            6 => Ok(Self::TelemetryBatch),
            7 => Ok(Self::Cancel),
            8 => Ok(Self::Ping),
            9 => Ok(Self::Pong),
            _ => Err(invalid_data(format!("unknown PXD1 message kind {value}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameHeader {
    pub kind: MessageKind,
    pub flags: u8,
    pub req_id: u32,
    pub json_len: u32,
    pub bin_len: u32,
}

impl FrameHeader {
    pub fn new(
        kind: MessageKind,
        req_id: u32,
        json_len: usize,
        bin_len: usize,
    ) -> io::Result<Self> {
        let json_len =
            u32::try_from(json_len).map_err(|_| invalid_input("PXD1 JSON header is too large"))?;
        let bin_len = u32::try_from(bin_len)
            .map_err(|_| invalid_input("PXD1 binary payload is too large"))?;
        let header = Self {
            kind,
            flags: 0,
            req_id,
            json_len,
            bin_len,
        };
        header.validate()?;
        Ok(header)
    }

    pub fn validate(self) -> io::Result<()> {
        if self.json_len as usize > PXD1_MAX_JSON {
            return Err(invalid_data(format!(
                "PXD1 JSON header exceeds {} bytes",
                PXD1_MAX_JSON
            )));
        }
        if self.bin_len as usize > PXD1_MAX_BINARY {
            return Err(invalid_data(format!(
                "PXD1 binary payload exceeds {} bytes",
                PXD1_MAX_BINARY
            )));
        }
        match self.kind {
            MessageKind::Ping | MessageKind::Pong if self.json_len != 0 || self.bin_len != 0 => {
                Err(invalid_data("PXD1 Ping/Pong frames must be empty"))
            }
            MessageKind::Cancel if self.bin_len != 0 => {
                Err(invalid_data("PXD1 Cancel frames cannot carry binary data"))
            }
            _ => Ok(()),
        }
    }

    pub fn encode(self) -> [u8; PXD1_HEADER_LEN] {
        let mut bytes = [0u8; PXD1_HEADER_LEN];
        bytes[..4].copy_from_slice(&PXD1_MAGIC);
        bytes[4..6].copy_from_slice(&PXD1_VERSION.to_le_bytes());
        bytes[6] = self.kind as u8;
        bytes[7] = self.flags;
        bytes[8..12].copy_from_slice(&self.req_id.to_le_bytes());
        bytes[12..16].copy_from_slice(&self.json_len.to_le_bytes());
        bytes[16..20].copy_from_slice(&self.bin_len.to_le_bytes());
        bytes
    }

    pub fn decode(bytes: [u8; PXD1_HEADER_LEN]) -> io::Result<Self> {
        if bytes[..4] != PXD1_MAGIC {
            return Err(invalid_data("bad PXD1 magic"));
        }
        let version = u16::from_le_bytes(bytes[4..6].try_into().expect("fixed header slice"));
        if version != PXD1_VERSION {
            return Err(invalid_data(format!(
                "unsupported PXD1 version {version}, expected {PXD1_VERSION}"
            )));
        }
        let header = Self {
            kind: MessageKind::try_from(bytes[6])?,
            flags: bytes[7],
            req_id: u32::from_le_bytes(bytes[8..12].try_into().expect("fixed header slice")),
            json_len: u32::from_le_bytes(bytes[12..16].try_into().expect("fixed header slice")),
            bin_len: u32::from_le_bytes(bytes[16..20].try_into().expect("fixed header slice")),
        };
        header.validate()?;
        Ok(header)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub header: FrameHeader,
    pub json: Vec<u8>,
    pub binary: Vec<u8>,
}

impl Frame {
    pub fn new(kind: MessageKind, req_id: u32, json: Vec<u8>, binary: Vec<u8>) -> io::Result<Self> {
        Ok(Self {
            header: FrameHeader::new(kind, req_id, json.len(), binary.len())?,
            json,
            binary,
        })
    }

    pub fn flags(mut self, flags: u8) -> io::Result<Self> {
        self.header.flags = flags;
        self.header.validate()?;
        Ok(self)
    }
}

pub fn write_frame(writer: &mut impl Write, frame: &Frame) -> io::Result<()> {
    frame.header.validate()?;
    if frame.json.len() != frame.header.json_len as usize
        || frame.binary.len() != frame.header.bin_len as usize
    {
        return Err(invalid_input("PXD1 frame lengths disagree with its header"));
    }
    writer.write_all(&frame.header.encode())?;
    writer.write_all(&frame.json)?;
    writer.write_all(&frame.binary)?;
    writer.flush()
}

pub fn read_frame(reader: &mut impl Read) -> io::Result<Frame> {
    let mut header_bytes = [0u8; PXD1_HEADER_LEN];
    reader.read_exact(&mut header_bytes)?;
    let header = FrameHeader::decode(header_bytes)?;
    let mut json = vec![0u8; header.json_len as usize];
    let mut binary = vec![0u8; header.bin_len as usize];
    reader.read_exact(&mut json)?;
    reader.read_exact(&mut binary)?;
    Ok(Frame {
        header,
        json,
        binary,
    })
}

fn invalid_data(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn invalid_input(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pxd1_header_is_exactly_twenty_little_endian_bytes() {
        let header = FrameHeader::new(MessageKind::Request, 0x0102_0304, 2, 3).unwrap();
        assert_eq!(
            header.encode(),
            [b'P', b'X', b'D', b'1', 1, 0, 3, 0, 4, 3, 2, 1, 2, 0, 0, 0, 3, 0, 0, 0,]
        );
    }

    #[test]
    fn frames_round_trip_json_and_raw_binary_without_json_byte_arrays() {
        let frame = Frame::new(
            MessageKind::Request,
            7,
            br#"{"type":"upload_flash_chunk"}"#.to_vec(),
            vec![0, 1, 2, 255],
        )
        .unwrap()
        .flags(FLAG_NON_RETRYABLE_EXACT)
        .unwrap();
        let mut wire = Vec::new();
        write_frame(&mut wire, &frame).unwrap();
        assert_eq!(&wire[..4], b"PXD1");
        assert_eq!(read_frame(&mut wire.as_slice()).unwrap(), frame);
    }

    #[test]
    fn malformed_magic_version_sizes_and_empty_ping_are_rejected() {
        let header = FrameHeader::new(MessageKind::Request, 1, 0, 0)
            .unwrap()
            .encode();
        let mut bad = header;
        bad[0] = b'X';
        assert!(FrameHeader::decode(bad).is_err());
        let mut bad = header;
        bad[4..6].copy_from_slice(&2u16.to_le_bytes());
        assert!(FrameHeader::decode(bad).is_err());
        let mut bad = header;
        bad[12..16].copy_from_slice(&((PXD1_MAX_JSON + 1) as u32).to_le_bytes());
        assert!(FrameHeader::decode(bad).is_err());
        assert!(FrameHeader::new(MessageKind::Ping, 1, 1, 0).is_err());
    }
}
