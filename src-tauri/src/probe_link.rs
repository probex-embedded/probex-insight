// SPDX-License-Identifier: BSD-3-Clause
//! Both links feed the same asynchronous session, including native GDB and RTT.
use crate::usb_bulk::{BulkInQueue, UsbBulk};
use probex_core::transport_wire::{FRAME_HEADER, MAX_FRAME};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{tcp::OwnedReadHalf, tcp::OwnedWriteHalf, TcpStream},
    sync::Mutex,
    time::{timeout_at, Instant},
};

#[derive(Clone)]
pub enum Sender {
    Usb(UsbBulk),
    Tcp(Arc<Mutex<Option<OwnedWriteHalf>>>),
}

pub enum Receiver {
    Usb(BulkInQueue),
    Tcp(OwnedReadHalf),
}

// Explicitly configured endpoints retain the original connection path.
pub fn endpoint() -> Option<String> {
    let addr = std::env::var("PROBEX_TCP")
        .ok()?
        .parse::<SocketAddr>()
        .ok()?;
    Some(format!("tcp://{addr}"))
}

pub async fn open(
    vid: u16,
    pid: u16,
    serial: Option<String>,
    lan: &crate::lan_discovery::LanDiscoveryState,
) -> Result<(String, Sender, Receiver), String> {
    if let Some(key) = serial.as_deref().filter(|s| s.starts_with("tcp://")) {
        let stream = if endpoint().as_deref() == Some(key) {
            let addr = &key["tcp://".len()..];
            tokio::time::timeout(Duration::from_secs(4), TcpStream::connect(addr))
                .await
                .map_err(|_| format!("ProbeX TCP timeout ({addr})"))?
                .map_err(|e| format!("ProbeX TCP {addr}: {e}"))?
        } else {
            lan.open_registered(key).await?
        };
        stream.set_nodelay(true).map_err(|e| e.to_string())?;
        let (rx, tx) = stream.into_split();
        return Ok((
            format!("ProbeX Ethernet {key}"),
            Sender::Tcp(Arc::new(Mutex::new(Some(tx)))),
            Receiver::Tcp(rx),
        ));
    }
    let usb = UsbBulk::open(vid, pid, serial)?;
    // WinUSB needs pending reads even when the process is descheduled.
    // At 200 kS/s, 96 requests × 341 samples cover 164 ms (768 KiB).
    let rx = usb.open_in_queue(if cfg!(windows) { 96 } else { 8 });
    Ok((usb.label.clone(), Sender::Usb(usb), Receiver::Usb(rx)))
}

impl Sender {
    pub async fn send(&self, frame: Vec<u8>, deadline: Instant) -> Result<(), String> {
        match self {
            Self::Usb(usb) => usb.send(frame).await,
            Self::Tcp(tx) => send_tcp(tx, &frame, deadline).await,
        }
    }
}

async fn send_tcp<W: tokio::io::AsyncWrite + Unpin>(
    tx: &Mutex<Option<W>>,
    frame: &[u8],
    deadline: Instant,
) -> Result<(), String> {
    timeout_at(deadline, async {
        let mut slot = tx.lock().await;
        // A cancelled or failed partial write must close the stream for all senders.
        let mut writer = slot.take().ok_or("ProbeX TCP connection closed")?;
        writer.write_all(frame).await.map_err(|e| e.to_string())?;
        *slot = Some(writer);
        Ok(())
    })
    .await
    .map_err(|_| "ProbeX TCP send timeout".to_string())?
}

impl Receiver {
    pub async fn next(&mut self) -> Result<Vec<u8>, String> {
        let rx = match self {
            Self::Usb(queue) => return queue.next().await,
            Self::Tcp(rx) => rx,
        };
        let mut frame = vec![0; FRAME_HEADER];
        rx.read_exact(&mut frame).await.map_err(|e| e.to_string())?;
        let len = FRAME_HEADER + u16::from_le_bytes([frame[4], frame[5]]) as usize;
        if len > MAX_FRAME {
            return Err(format!("Oversize ProbeX TCP frame ({len})"));
        }
        frame.resize(len, 0);
        rx.read_exact(&mut frame[FRAME_HEADER..])
            .await
            .map_err(|e| e.to_string())?;
        #[cfg(target_os = "linux")]
        if frame[0] == 3 && matches!(frame[6], 3 | 11) {
            // A delayed TCP ACK can stall the probe's next SWD receipt.
            let _ = rustix::net::sockopt::set_tcp_quickack(rx.as_ref(), true);
        }
        Ok(frame)
    }
}

#[tokio::test]
async fn tcp_reassembles_fragments_and_preserves_the_next_frame() {
    use tokio::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let (mut peer, _) = listener.accept().await.unwrap();
    let (read, _) = client.into_split();
    let mut rx = Receiver::Tcp(read);
    let mut frame = vec![0x55; MAX_FRAME];
    frame[4..6].copy_from_slice(&((MAX_FRAME - FRAME_HEADER) as u16).to_le_bytes());
    let empty = [2, 1, 0, 0, 0, 0, 1, 0];
    let send = async {
        peer.write_all(&frame[..3]).await.unwrap();
        tokio::task::yield_now().await;
        peer.write_all(&frame[3..23]).await.unwrap();
        tokio::task::yield_now().await;
        peer.write_all(&[&frame[23..], &empty].concat())
            .await
            .unwrap();
    };
    let receive = async {
        assert_eq!(rx.next().await.unwrap(), frame);
        assert_eq!(rx.next().await.unwrap(), empty);
    };
    tokio::join!(send, receive);
}

#[tokio::test]
async fn tcp_timeout_keeps_queued_writer() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let (_peer, _) = listener.accept().await.unwrap();
    let (_, tx) = client.into_split();
    let slot = Arc::new(Mutex::new(Some(tx)));
    let link = Sender::Tcp(slot.clone());
    let deadline = || Instant::now() + Duration::from_millis(50);
    let lock = slot.lock().await;
    assert_eq!(
        link.send(vec![0; 8], deadline()).await.unwrap_err(),
        "ProbeX TCP send timeout"
    );
    drop(lock);
    link.send(vec![0; 8], deadline()).await.unwrap();

    assert!(slot.lock().await.is_some());
}

#[tokio::test]
async fn tcp_timeout_discards_partial_frame() {
    // Force a partial write independently of the OS loopback send buffer.
    let (writer, mut reader) = tokio::io::duplex(4);
    let slot = Arc::new(Mutex::new(Some(writer)));
    let other = slot.clone();
    let deadline = || Instant::now() + Duration::from_millis(50);
    assert_eq!(
        send_tcp(&slot, b"abcdefgh", deadline()).await.unwrap_err(),
        "ProbeX TCP send timeout"
    );
    assert_eq!(
        send_tcp(&other, b"ijkl", deadline()).await.unwrap_err(),
        "ProbeX TCP connection closed"
    );
    let mut received = Vec::new();
    tokio::time::timeout(Duration::from_secs(1), reader.read_to_end(&mut received))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(received, b"abcd");
}
