// SPDX-License-Identifier: BSD-3-Clause

//! Stateful device operations that need one uninterrupted claim across callbacks.
//! Keep the transport private. A daemon claim owns its lease until the port drops.

use probex_core::{
    CortexWire, ElectricalCapabilities, ElectricalStatus, FlashLoader, FlashPhase, JtagTunnelInfo,
    ProberError, Session, TunnelTransport,
};
use probex_proto::{ClientError, TransportType};

use super::{kind_byte_of, map_err, map_live, RuntimeClient, SessionError};

impl RuntimeClient {
    fn device_session(&self, probe: &str) -> Result<Session, ClientError> {
        #[cfg(unix)]
        if let super::ClientBackend::Daemon(client) = &self.backend {
            let opened = self.attach_raw(probe, TransportType::Jtag4Wire, 1_000_000)?;
            let transport = super::DaemonTunnelTransport {
                client: client.clone(),
                session: opened.session,
                max_payload: 8180,
            };
            return map_err(initialized(Box::new(transport)).map_err(SessionError::from));
        }
        map_err(map_live(self, "device_session")?.open_one_shot_control(probe))
    }

    /// Initialize the probe only. The Cortex script owns link selection and DAP attach.
    pub fn open_cortex_wire(&self, probe: &str) -> Result<Box<dyn CortexWire>, ClientError> {
        Ok(Box::new(self.device_session(probe)?))
    }

    pub fn open_riscv_flash(
        &self,
        probe: &str,
        transport: TransportType,
        clock_hz: u32,
        hart: u32,
    ) -> Result<RiscvFlashSession, ClientError> {
        let mut flash = RiscvFlashSession {
            session: self.device_session(probe)?,
            released: false,
        };
        map_err(
            flash
                .session
                .configure_transport(kind_byte_of(transport), clock_hz)
                .and_then(|_| flash.session.use_hart(hart))
                .map_err(SessionError::from),
        )?;
        Ok(flash)
    }

    pub fn open_spi_port(&self, probe: &str, instance: u8) -> Result<SpiPort, ClientError> {
        map_err(SpiPort::open(self.device_session(probe)?, instance).map_err(SessionError::from))
    }

    pub fn open_jtag_port(&self, probe: &str) -> Result<JtagPort, ClientError> {
        Ok(JtagPort {
            session: self.device_session(probe)?,
            bus: Jtag,
        })
    }
}

fn initialized(transport: Box<dyn TunnelTransport>) -> Result<Session, ProberError> {
    let mut session = Session::new(transport);
    session.init()?;
    Ok(session)
}

/// One selected hart. A multi-bank image can use a different loader per segment.
pub struct RiscvFlashSession {
    session: Session,
    released: bool,
}

impl RiscvFlashSession {
    pub fn select_loader(&mut self, loader: FlashLoader) -> Result<(), ProberError> {
        self.session.set_flash_loader(loader)
    }

    pub fn program_verified(
        &mut self,
        image: &[u8],
        base: u64,
        preserve_edges: bool,
        progress: impl FnMut(FlashPhase, usize, usize) -> Result<(), ProberError>,
    ) -> Result<(), ProberError> {
        let report = self
            .session
            .flash_verified_checked(image, base, preserve_edges, progress)?;
        if !report.is_some_and(|report| report.mismatches.is_empty()) {
            return Err(ProberError::Protocol(format!(
                "Flash verification failed at {base:#010x}"
            )));
        }
        Ok(())
    }

    pub fn erase(
        &mut self,
        base: u32,
        len: Option<u32>,
        progress: impl FnMut(usize, usize) -> Result<(), ProberError>,
    ) -> Result<(), ProberError> {
        self.session
            .flash_erase_sectors_checked(base, len, progress)
    }

    pub fn finish(mut self) -> Result<(), ProberError> {
        self.released = true;
        self.session.release_transport()
    }
}

impl Drop for RiscvFlashSession {
    fn drop(&mut self) {
        if !self.released {
            let _ = self.session.release_transport();
        }
    }
}

/// Keep voltage checks and queued transfers on the same USB claim.
pub struct PeripheralPort<B> {
    session: Session,
    bus: B,
}

pub struct Spi {
    instance: u8,
}
pub struct Jtag;
pub type SpiPort = PeripheralPort<Spi>;
pub type JtagPort = PeripheralPort<Jtag>;

impl<B> PeripheralPort<B> {
    pub fn electrical_capabilities(&mut self) -> Result<ElectricalCapabilities, ProberError> {
        self.session.electrical_capabilities()
    }

    pub fn electrical_status(&mut self) -> Result<ElectricalStatus, ProberError> {
        self.session.electrical_status()
    }
}

impl SpiPort {
    pub fn from_transport(
        transport: Box<dyn TunnelTransport>,
        instance: u8,
    ) -> Result<Self, ProberError> {
        Self::open(initialized(transport)?, instance)
    }

    fn open(mut session: Session, instance: u8) -> Result<Self, ProberError> {
        if !session
            .tunnels()?
            .iter()
            .any(|&(id, major, _)| id == 0x11 && major == 1)
        {
            return Err(ProberError::Protocol(
                "Debugger firmware does not expose ProbeX SPI tunnel 0x11".into(),
            ));
        }
        Ok(Self {
            session,
            bus: Spi { instance },
        })
    }

    pub fn command(&mut self, request: &[u8]) -> Result<Vec<u8>, ProberError> {
        self.session.spi_command(self.bus.instance, request)
    }

    pub fn write_queued(
        &mut self,
        data: &[u8],
        tx_max: usize,
        hold_selected: bool,
        progress: impl FnMut(usize),
        cancelled: impl FnMut() -> bool,
    ) -> Result<(), ProberError> {
        self.session.spi_write_queued_cancellable(
            self.bus.instance,
            data,
            tx_max,
            hold_selected,
            progress,
            cancelled,
        )
    }
}

impl JtagPort {
    pub fn capabilities(&mut self) -> Result<(JtagTunnelInfo, Vec<u32>), ProberError> {
        let info = self.session.jtag_interface_info()?;
        Ok((info, self.session.enumerate_jtag()?.frequencies_hz))
    }

    pub fn set_clock(&mut self, hz: u32) -> Result<u32, ProberError> {
        self.session
            .configure_transport_pins(kind_byte_of(TransportType::Jtag4Wire), hz)
    }

    pub fn shift_queued(
        &mut self,
        tms: &[u8],
        tdi: &[u8],
        count: u32,
        max_cycles: u16,
        cancelled: impl FnMut() -> bool,
    ) -> Result<Vec<u8>, ProberError> {
        self.session
            .jtag_execute_bits_queued_cancellable(tms, tdi, count, max_cycles, cancelled)
    }

    pub fn release_transport(&mut self) -> Result<(), ProberError> {
        self.session.release_transport()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_core::TransportError;
    use std::sync::mpsc;

    struct Probe(mpsc::Sender<u8>);

    impl TunnelTransport for Probe {
        fn exchange(&mut self, tunnel: u8, payload: &[u8]) -> Result<Vec<u8>, TransportError> {
            self.0
                .send(payload[0])
                .map_err(|_| TransportError::SessionLost("probe unplugged".into()))?;
            if tunnel == 0x11 {
                return Ok(vec![payload[0], 0]);
            }
            assert_eq!(tunnel, 0);
            match payload {
                [1, ..] => Ok(vec![1, 0, 2, 0, 0, 0xf4, 0x1f, 1, 0, 0, 0]),
                [2] => Ok(vec![2, 0, 1, 0x11, 2, 0]),
                [0x23] => Ok(vec![0x23, 0]),
                _ => panic!("unexpected command: {payload:?}"),
            }
        }
        fn exchange_stream(&mut self, _: u8, _: &[u8]) -> Result<Vec<Vec<u8>>, TransportError> {
            unreachable!()
        }
        fn exchange_deferred_response_with_status(
            &mut self,
            _: u8,
            _: &[Vec<u8>],
        ) -> Result<(Vec<u8>, u8), TransportError> {
            unreachable!()
        }
        fn max_payload(&self) -> usize {
            8180
        }
        fn set_max_payload(&mut self, _: usize) {}
        fn set_session_nonce(&mut self, _: u32) {}
    }

    #[test]
    fn cancelled_erase_releases_once_without_submitting_flash_commands() {
        for cancel in [true, false] {
            let (tx, rx) = mpsc::channel();
            let mut flash = RiscvFlashSession {
                session: initialized(Box::new(Probe(tx))).unwrap(),
                released: false,
            };
            if cancel {
                let result = flash.erase(0x8000_0000, None, |done, total| {
                    assert_eq!((done, total), (0, 0));
                    Err(ProberError::Protocol("cancelled".into()))
                });
                assert!(
                    matches!(result, Err(ProberError::Protocol(message)) if message == "cancelled")
                );
                drop(flash);
            } else {
                flash.finish().unwrap();
            }
            assert_eq!(rx.try_iter().collect::<Vec<_>>(), [1, 0x23]);
        }
    }

    #[test]
    fn cancelled_spi_queue_stops_after_the_confirmed_chunk_and_allows_close() {
        let (tx, rx) = mpsc::channel();
        let mut port = SpiPort {
            session: initialized(Box::new(Probe(tx))).unwrap(),
            bus: Spi { instance: 0 },
        };
        let bytes = std::cell::Cell::new(0);
        let error = port
            .write_queued(&[0; 24], 8, false, |n| bytes.set(n), || bytes.get() != 0)
            .unwrap_err();
        assert!(error.to_string().contains("cancelled"));
        assert_eq!(bytes.get(), 8);
        port.command(&[3]).unwrap();
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [1, 0x10, 3]);
    }

    #[test]
    fn unplug_during_final_release_retires_clean_sessions() {
        use crate::{runtime::ClientBackend, SessionMode};
        let mut client = RuntimeClient::open();
        let ClientBackend::Live(live) = client.clone().backend else {
            unreachable!()
        };
        for mode in [
            SessionMode::Riscv,
            SessionMode::ArmSwd,
            SessionMode::ArmJtag,
            SessionMode::RawTap,
        ] {
            let (tx, rx) = mpsc::channel();
            let id = client
                .open_custom_session_for_test(
                    mode,
                    TransportType::Jtag4Wire,
                    1_000_000,
                    initialized(Box::new(Probe(tx))).unwrap(),
                )
                .unwrap();
            drop(rx);
            client.detach(id, false).unwrap();
            assert!(!live.sessions.lock().unwrap().contains_key(&id));
        }
    }

    #[test]
    fn direct_detach_stops_capture_before_releasing_the_transport() {
        use crate::{runtime::ClientBackend, SessionMode};
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let (tx, rx) = mpsc::channel();
        let mut client = RuntimeClient::open();
        let session = client
            .open_custom_session_for_test(
                SessionMode::ArmSwd,
                TransportType::Jtag4Wire,
                1_000_000,
                initialized(Box::new(Probe(tx))).unwrap(),
            )
            .unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let ClientBackend::Live(live) = client.clone().backend else {
            unreachable!()
        };
        live.sessions
            .lock()
            .unwrap()
            .get_mut(&session)
            .unwrap()
            .arm_capture_stop = Some(stop.clone());
        assert!(live.command_tx(session).is_err());
        client.detach(session, false).unwrap();
        assert!(stop.load(Ordering::Acquire));
        assert!(!live.sessions.lock().unwrap().contains_key(&session));
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [1, 0x23]);
    }

    #[test]
    fn provisional_attach_releases_pins_on_unwind() {
        let (tx, rx) = mpsc::channel();
        let outcome = std::panic::catch_unwind(|| {
            let _pending =
                crate::runtime::PendingAttach::new(initialized(Box::new(Probe(tx))).unwrap());
            panic!("simulated attach failure");
        });
        assert!(outcome.is_err());
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [1, 0x23]);
    }

    #[test]
    fn incompatible_spi_version_is_rejected_before_bus_configuration() {
        let (tx, rx) = mpsc::channel();
        assert!(SpiPort::from_transport(Box::new(Probe(tx)), 0).is_err());
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [1, 2]);
    }
}
