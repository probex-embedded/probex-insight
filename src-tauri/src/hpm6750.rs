// SPDX-License-Identifier: BSD-3-Clause
//! CPU1 ownership is scoped to the USB handle. All operations run under the
//! same lock as SELECT_HART, so a monitor/step cannot see a half-switched hart.
use super::*;

const LP: u32 = 0xf4002c00;
const ENTRY: u32 = LP + 8;
const FLAG: u32 = LP + 12;
const RESET1: u32 = 0xf4001440;
const HOLD: u32 = 1 << 16;
const CONFIG: u32 = HOLD | 3;
// SDK boards/openocd/soc/hpm6750-dual-core.cfg, ROM v1.1.0 only.
const ROM: [u32; 3] = [0x56010100, 0x2001ff78, 0x200184f4];
const WAIT: u32 = 0x2001660c;
const KEY: u32 = 0xc1bef1a9;

#[derive(Clone, Copy)]
pub(super) struct Parked {
    config: u32,
    entry: u32,
    flag: u32,
    released: bool,
}

fn request(addr: u32, count: u8) -> [u8; 11] {
    let mut data = [4, count, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    data[3..7].copy_from_slice(&addr.to_le_bytes());
    data
}

async fn read(state: &ProbeXUsbState, h: &mut ActiveUsbHandle, addr: u32) -> Result<u32, String> {
    let data = state
        .exchange(h, 1, 0x27, 0, &request(addr, 1), 500)
        .await?;
    Ok(u32::from_le_bytes(
        data.try_into().map_err(|_| "Invalid CPU1 SBA response")?,
    ))
}

async fn write(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    addr: u32,
    value: u32,
) -> Result<(), String> {
    let mut data = [0; 16];
    data[..11].copy_from_slice(&request(addr, 1));
    data[12..].copy_from_slice(&value.to_le_bytes());
    state.exchange(h, 1, 0x28, 0, &data, 500).await?;
    Ok(())
}

async fn verify(state: &ProbeXUsbState, h: &mut ActiveUsbHandle) -> Result<(), String> {
    let rom = state
        .exchange(h, 1, 0x27, 0, &request(0x2001ff00, 3), 500)
        .await?;
    if !rom
        .iter()
        .copied()
        .eq(ROM.into_iter().flat_map(u32::to_le_bytes))
    {
        return Err("HPM6750 ROM 版本未经验证，未修改 CPU1 启动配置".into());
    }
    Ok(())
}

pub(super) async fn prepare(state: &ProbeXUsbState, h: &mut ActiveUsbHandle) -> Result<(), String> {
    if h.cpu1.is_some() {
        return Ok(());
    }
    let lp = read(state, h, LP).await?;
    if lp & HOLD == 0 {
        return Ok(());
    }
    verify(state, h).await?;
    if read(state, h, RESET1).await? & 0x11 != 0 {
        return Err("CPU1 正在复位".into());
    }
    h.cpu1 = Some(Parked {
        config: lp & CONFIG,
        entry: read(state, h, ENTRY).await?,
        flag: read(state, h, FLAG).await?,
        released: false,
    });
    write(state, h, ENTRY, WAIT).await?;
    write(state, h, FLAG, KEY).await?;
    if read(state, h, ENTRY).await? != WAIT || read(state, h, FLAG).await? != KEY {
        return Err("CPU1 启动寄存器回读失败".into());
    }
    // A timeout after the LP write does not imply the CPU stayed parked.
    h.cpu1.as_mut().unwrap().released = true;
    write(state, h, LP, lp & 3).await?;
    tokio::time::sleep(Duration::from_millis(10)).await;
    if read(state, h, LP).await? & HOLD != 0 {
        return Err("CPU1 未释放".into());
    }
    Ok(())
}

pub(super) async fn restore(state: &ProbeXUsbState, h: &mut ActiveUsbHandle) -> Result<(), String> {
    let Some(saved) = h.cpu1 else {
        return Ok(());
    };
    verify(state, h).await?;
    state.exchange(h, 1, 6, 0, &0u32.to_le_bytes(), 500).await?;
    h.snapshot = None;
    // Never echo LP event flags (write-one-to-clear) or reset the entire SoC.
    write(state, h, LP, saved.config).await?;
    write(state, h, ENTRY, saved.entry).await?;
    write(state, h, FLAG, saved.flag).await?;
    if read(state, h, LP).await? & CONFIG != saved.config {
        return Err("CPU1 未停驻，已取消 CPU1 复位".into());
    }
    if saved.released {
        write(state, h, RESET1, 1).await?;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    if read(state, h, LP).await? & CONFIG != saved.config
        || read(state, h, ENTRY).await? != saved.entry
        || read(state, h, FLAG).await? != saved.flag
    {
        return Err("CPU1 停驻配置恢复校验失败".into());
    }
    h.cpu1 = None;
    Ok(())
}
