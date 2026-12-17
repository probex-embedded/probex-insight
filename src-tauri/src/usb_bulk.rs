// SPDX-License-Identifier: BSD-3-Clause
//! Native USB binding shared by the desktop and native transport entry points.
use nusb::transfer::{Queue, RequestBuffer};

const PROBEX_INTERFACE: u8 = 0;
const PROBEX_EP_OUT: u8 = 0x02;
const PROBEX_EP_IN: u8 = 0x81;
const PROBEX_IN_BUF_LEN: usize = 8192;

pub fn device_key(d: &nusb::DeviceInfo) -> String {
    d.serial_number()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("USB-{:03}:{:03}", d.bus_number(), d.device_address()))
}

#[derive(Clone)]
pub struct UsbBulk {
    pub label: String,
    interface: nusb::Interface,
    max_packet_out: usize,
}

impl UsbBulk {
    pub fn open(vid: u16, pid: u16, serial_number: Option<String>) -> Result<Self, String> {
        let mut matches = nusb::list_devices()
            .map_err(|e| format!("Failed to enumerate USB devices: {e}"))?
            .filter(|d| {
                d.vendor_id() == vid
                    && d.product_id() == pid
                    && serial_number
                        .as_deref()
                        .map(|want| device_key(d) == want)
                        .unwrap_or(true)
            });
        let dev_info = matches.next().ok_or_else(|| {
            format!(
                "未找到匹配的 ProbeX USB 设备 (VID=0x{:04X}, PID=0x{:04X}, SN={:?})，请检查硬件连接与 WinUSB 驱动。",
                vid, pid, serial_number,
            )
        })?;

        if matches.next().is_some() {
            return Err("检测到多支 ProbeX，请先扫描并选择指定设备。".into());
        }
        let sn_suffix = dev_info
            .serial_number()
            .map(|s| format!(" [SN:{s}]"))
            .unwrap_or_default();
        let product_label = format!(
            "{}{}",
            dev_info
                .product_string()
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("ProbeX USB {:04X}:{:04X}", vid, pid)),
            sn_suffix
        );

        let device = dev_info
            .open()
            .map_err(|e| format!("无法打开 ProbeX USB 设备: {e}"))?;

        let interface = device
            .claim_interface(PROBEX_INTERFACE)
            .map_err(|e| format!("无法占用 WinUSB Interface 0: {e}"))?;

        let max_packet_out = device
            .active_configuration()
            .ok()
            .and_then(|cfg| {
                cfg.interfaces()
                    .find(|i| i.interface_number() == PROBEX_INTERFACE)
                    .and_then(|i| {
                        let alt = i.alt_settings().next()?;
                        let endpoint = alt.endpoints().find(|ep| ep.address() == PROBEX_EP_OUT)?;
                        Some(endpoint.max_packet_size())
                    })
            })
            .unwrap_or(512);

        Ok(Self {
            label: product_label,
            interface,
            max_packet_out,
        })
    }

    pub async fn send(&self, frame: Vec<u8>) -> Result<(), String> {
        let len = frame.len();
        let sent = self
            .interface
            .bulk_out(PROBEX_EP_OUT, frame)
            .await
            .into_result()
            .map_err(|e| format!("Bulk OUT 0x02 写入失败: {e}"))?;
        if sent.actual_length() != len {
            return Err(format!(
                "Bulk OUT short transfer: {} / {len}",
                sent.actual_length()
            ));
        }
        if len > 0 && self.max_packet_out > 0 && len.is_multiple_of(self.max_packet_out) {
            self.interface
                .bulk_out(PROBEX_EP_OUT, Vec::new())
                .await
                .into_result()
                .map_err(|e| format!("Bulk OUT ZLP 发送失败: {e}"))?;
        }
        Ok(())
    }

    pub fn open_in_queue(&self, depth: usize) -> BulkInQueue {
        let mut queue = self.interface.bulk_in_queue(PROBEX_EP_IN);
        for _ in 0..depth.max(1) {
            queue.submit(RequestBuffer::new(PROBEX_IN_BUF_LEN));
        }
        BulkInQueue { queue }
    }
}

pub struct BulkInQueue {
    queue: Queue<RequestBuffer>,
}

impl BulkInQueue {
    pub async fn next(&mut self) -> Result<Vec<u8>, String> {
        let res = self
            .queue
            .next_complete()
            .await
            .into_result()
            .map_err(|e| format!("Bulk IN 0x81 读取失败: {e}"));
        if res.is_ok() {
            self.queue.submit(RequestBuffer::new(PROBEX_IN_BUF_LEN));
        }
        res
    }
}
