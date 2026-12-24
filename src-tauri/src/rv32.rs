// SPDX-License-Identifier: BSD-3-Clause
//! RV32 wire format shared by the desktop executor and the GDB adapter.
pub const CORE: usize = 33;
pub const STOP: usize = 42;
pub const REG_BATCH: u8 = 0x1c;
pub const WRITE_REGS: u8 = 0x1d;
pub const MEMORY_LIMIT: usize = 1024;
pub const READ_CPU: u8 = 0x1e;
pub const WRITE_CPU: u8 = 0x1f;

fn regno(index: usize) -> u16 {
    if index < 32 {
        0x1000 + index as u16
    } else {
        [
            0x7b1, 0x300, 0x301, 0x304, 0x305, 0x341, 0x342, 0x343, 0x344, 0x7b0,
        ][index - 32]
    }
}

pub fn batch(count: usize) -> Vec<u8> {
    let mut bytes = (count as u16).to_le_bytes().to_vec();
    for i in 0..count {
        bytes.push(4);
        bytes.extend_from_slice(&regno(i).to_le_bytes());
    }
    bytes
}

pub fn registers(data: &[u8], count: usize) -> Result<Vec<u32>, String> {
    if data.len() != 2 + 6 * count || data[..2] != (count as u16).to_le_bytes() {
        return Err("Invalid RV32 register batch".into());
    }
    data[2..]
        .as_chunks::<6>()
        .0
        .iter()
        .map(|item| {
            if item[..2] != [0, 4] {
                return Err("Invalid RV32 register status or width".into());
            }
            Ok(u32::from_le_bytes(item[2..].try_into().unwrap()))
        })
        .collect()
}

pub fn write_register(index: usize, data: &[u8]) -> Option<Vec<u8>> {
    if index == 0 || index >= CORE || data.len() != 4 {
        return None;
    }
    let mut bytes = vec![1, 0, 4];
    bytes.extend_from_slice(&regno(index).to_le_bytes());
    bytes.extend_from_slice(data);
    Some(bytes)
}

pub fn memory(address: u32, length: usize, data: Option<&[u8]>) -> Option<Vec<u8>> {
    if !(1..=MEMORY_LIMIT).contains(&length) || address.checked_add((length - 1) as u32).is_none() {
        return None;
    }
    let width = if (address as usize | length) & 3 == 0 {
        4
    } else {
        1
    };
    let mut bytes = vec![width as u8];
    bytes.extend_from_slice(&((length / width) as u16).to_le_bytes());
    bytes.extend_from_slice(&u64::from(address).to_le_bytes());
    if let Some(data) = data {
        if data.len() != length {
            return None;
        }
        bytes.push(0);
        bytes.extend_from_slice(data);
    }
    Some(bytes)
}

#[test]
fn gdb_and_desktop_share_the_same_core_prefix_and_receipts() {
    let g = batch(CORE);
    assert_eq!(&g[..5], &[33, 0, 4, 0, 16]);
    assert_eq!(&g[98..], &[4, 0xb1, 7]);
    assert_eq!(&g[2..], &batch(STOP)[2..101]);
    assert_eq!(
        write_register(32, &[2, 0, 0, 0]).unwrap(),
        [1, 0, 4, 0xb1, 7, 2, 0, 0, 0]
    );
    assert!(write_register(33, &[0; 4]).is_none());
    assert_eq!(
        memory(0x80200, 4, None).unwrap(),
        [4, 1, 0, 0, 2, 8, 0, 0, 0, 0, 0]
    );
    assert_eq!(
        memory(0x80201, 2, Some(&[9, 8])).unwrap(),
        [1, 2, 0, 1, 2, 8, 0, 0, 0, 0, 0, 0, 9, 8]
    );
    assert!(memory(u32::MAX, 2, None).is_none());
    assert!(memory(0, 8, Some(&[0; 4])).is_none());
}
