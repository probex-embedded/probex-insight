// SPDX-License-Identifier: BSD-3-Clause

//! Bounded GPIO operations for the CLI and desktop. The probe owns the
//! timing, while the host owns the USB session and collects each pin's receipt.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use probex_core::{
    FirmwareStatus, GpioCapabilities, GpioLease, GpioLine, GpioLineConfig, GpioRecord, GpioResult,
    GpioRun, GpioSample, GpioStep, ProberError, Session,
};
use probex_proto::{ClientError, DaemonError};
use serde::{Deserialize, Serialize};

use crate::runtime::{ClientBackend, LiveRuntime};
use crate::RuntimeClient;

const LEASE_ID: u32 = 1;
const OP_ID: u32 = 1;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GpioBias {
    #[default]
    None,
    PullUp,
    PullDown,
}

impl GpioBias {
    fn wire(self) -> u8 {
        match self {
            Self::None => 0,
            Self::PullUp => 1,
            Self::PullDown => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GpioPinMode {
    Input,
    PushPull,
    OpenDrain,
}

impl GpioPinMode {
    fn wire(self) -> u8 {
        match self {
            Self::Input => 0,
            Self::PushPull => 1,
            Self::OpenDrain => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GpioSpiConfig {
    pub instance: u8,
    pub hz: u32,
    pub mode: u8,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GpioLeaseConfig {
    pub lease_ms: u32,
    pub mode: GpioPinMode,
    pub bias: GpioBias,
    pub initial: bool,
    pub spi: Option<GpioSpiConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpioLeaseReceipt {
    pub gpio_session: u32,
    pub instance: u8,
    pub pin: GpioLine,
    pub lease: GpioLease,
    pub spi_hz: Option<u32>,
    pub spi_instance: Option<u8>,
    pub timebase_hz: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GpioRunRequest {
    pub op_id: u32,
    pub timeout_us: u32,
    pub rising: bool,
    pub falling: bool,
    pub debounce_us: u32,
    pub steps: Vec<GpioStepRequest>,
    pub require_hw: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GpioEdge {
    Rising,
    Falling,
    Either,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GpioChipSelect {
    Single,
    Begin,
    Continue,
    End,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum GpioStepRequest {
    Set {
        level: bool,
        timeout_us: u32,
    },
    Sample {
        timeout_us: u32,
    },
    Delay {
        duration_us: u32,
        timeout_us: u32,
    },
    Pulse {
        level: bool,
        duration_us: u32,
        timeout_us: u32,
    },
    WaitLevel {
        level: bool,
        stable_us: u32,
        timeout_us: u32,
    },
    WaitEdge {
        edge: GpioEdge,
        since: u32,
        timeout_us: u32,
    },
    DelayTicks {
        ticks: u32,
        timeout_us: u32,
    },
    SpiTx {
        cs: GpioChipSelect,
        tx: Vec<u8>,
        timeout_us: u32,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GpioReleaseReceipt {
    pub cleanup: u8,
    pub unconfirmed_mask: u32,
}

#[derive(Default)]
pub(crate) struct GpioControlStore {
    next_id: u32,
    ports: BTreeMap<u32, GpioPort>,
    connections: BTreeMap<String, GpioConnection>,
}

struct GpioConnection {
    session: Session,
    caps: Vec<GpioCapabilities>,
}

struct GpioPort {
    probe: String,
    instance: u8,
    config: GpioLeaseConfig,
    spi_hz: Option<u32>,
    spi_instance: u8,
    last_op: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum GpioAction {
    Read,
    Pulse {
        duration_us: u32,
        high: bool,
        open_drain: bool,
    },
    Capture {
        duration_us: u32,
        rising: bool,
        falling: bool,
        debounce_us: u32,
    },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GpioMeasurement {
    pub instance: u8,
    pub pin: String,
    pub timebase_hz: u32,
    pub initial: GpioSample,
    pub final_sample: Option<GpioSample>,
    pub result: Option<GpioResult>,
    pub edges: Vec<GpioRecord>,
}

impl GpioControlStore {
    pub(crate) fn lease(
        &mut self,
        probe: &str,
        instance: u8,
        config: GpioLeaseConfig,
        open: impl FnOnce() -> Result<Session, ClientError>,
    ) -> Result<GpioLeaseReceipt, ClientError> {
        let result = self.lease_inner(probe, instance, config, open);
        if result.is_err() && !self.ports.values().any(|port| port.probe == probe) {
            self.connections.remove(probe);
        }
        result
    }

    fn lease_inner(
        &mut self,
        probe: &str,
        instance: u8,
        config: GpioLeaseConfig,
        open: impl FnOnce() -> Result<Session, ClientError>,
    ) -> Result<GpioLeaseReceipt, ClientError> {
        if instance >= 32 {
            return Err(invalid_client("GPIO instance must be 0 through 31"));
        }
        if config.lease_ms == 0 {
            return Err(invalid_client("GPIO lease must be at least 1 ms"));
        }
        if self
            .ports
            .values()
            .any(|port| port.probe == probe && port.instance == instance)
        {
            return Err(ClientError::ResourceConflict {
                message: format!("GPIO instance {instance} already has an open session"),
            });
        }
        if let Some(spi) = config.spi {
            if spi.instance > 7 || spi.hz == 0 || spi.mode > 3 {
                return Err(invalid_client(
                    "SPI instance must be 0 through 7, baud rate must be positive, and mode must be 0 through 3",
                ));
            }
        }

        if !self.connections.contains_key(probe) {
            let mut session = open()?;
            let caps = session.gpio_capabilities().map_err(gpio_error)?;
            self.connections
                .insert(probe.to_string(), GpioConnection { session, caps });
        }

        let id = self
            .next_id
            .checked_add(1)
            .ok_or_else(|| invalid_client("no more GPIO session IDs"))?;
        self.next_id = id;

        let (lease, pin, timebase_hz, spi_hz) = {
            let connection = self
                .connections
                .get_mut(probe)
                .expect("GPIO connection inserted above");
            let caps = connection
                .caps
                .iter()
                .find(|caps| caps.instance == instance)
                .cloned()
                .ok_or_else(|| {
                    invalid_client(format!("GPIO instance {instance} is unavailable"))
                })?;
            let lease = connection
                .session
                .gpio_acquire(
                    instance,
                    id,
                    config.lease_ms,
                    GpioLineConfig {
                        mode: config.mode.wire(),
                        bias: config.bias.wire(),
                        initial: config.initial,
                    },
                )
                .map_err(gpio_error)?;
            let spi_hz = match config.spi {
                Some(spi) => {
                    let mut request = vec![2];
                    request.extend_from_slice(&spi.hz.to_le_bytes());
                    request.push(spi.mode);
                    let reply = match connection.session.spi_command(spi.instance, &request) {
                        Ok(reply) => reply,
                        Err(error) => {
                            let _ = connection.session.gpio_release(instance, id);
                            return Err(gpio_error(error));
                        }
                    };
                    match reply.as_slice() {
                        [2, 0, a, b, c, d] => Some(u32::from_le_bytes([*a, *b, *c, *d])),
                        _ => {
                            let _ = connection.session.gpio_release(instance, id);
                            return Err(ClientError::Daemon(DaemonError::Other {
                                message: "invalid SPI open receipt".into(),
                            }));
                        }
                    }
                }
                None => None,
            };
            (lease, caps.pin, caps.timebase_hz, spi_hz)
        };

        let spi_instance = config.spi.map_or(0, |spi| spi.instance);
        self.ports.insert(
            id,
            GpioPort {
                probe: probe.to_string(),
                instance,
                config,
                spi_hz,
                spi_instance,
                last_op: None,
            },
        );
        Ok(GpioLeaseReceipt {
            gpio_session: id,
            instance,
            pin,
            lease,
            spi_hz,
            spi_instance: spi_hz.map(|_| spi_instance),
            timebase_hz,
        })
    }

    pub(crate) fn config(
        &mut self,
        id: u32,
        lease_ms: u32,
        mode: GpioPinMode,
        bias: GpioBias,
        initial: bool,
    ) -> Result<GpioLease, ClientError> {
        if lease_ms == 0 {
            return Err(invalid_client("GPIO lease must be at least 1 ms"));
        }
        let (probe, instance) = self.port_identity(id)?;
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        let (cleanup, unconfirmed) = connection
            .session
            .gpio_release(instance, id)
            .map_err(gpio_error)?;
        if cleanup != 0 || unconfirmed != 0 {
            return Err(ClientError::Daemon(DaemonError::Other {
                message: format!(
                    "GPIO instance {instance} release returned {cleanup}, unconfirmed mask {unconfirmed:#x}"
                ),
            }));
        }
        let lease = connection
            .session
            .gpio_acquire(
                instance,
                id,
                lease_ms,
                GpioLineConfig {
                    mode: mode.wire(),
                    bias: bias.wire(),
                    initial,
                },
            )
            .map_err(gpio_error)?;
        if let Some(port) = self.ports.get_mut(&id) {
            port.config.lease_ms = lease_ms;
            port.config.mode = mode;
            port.config.bias = bias;
            port.config.initial = initial;
        }
        Ok(lease)
    }

    pub(crate) fn read(&mut self, id: u32) -> Result<GpioSample, ClientError> {
        let (probe, instance) = self.port_identity(id)?;
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        connection
            .session
            .gpio_read(instance, id, 1 << instance)
            .map_err(gpio_error)
    }

    pub(crate) fn renew(&mut self, id: u32, expires_tick: u64) -> Result<(u64, u64), ClientError> {
        let (probe, instance) = self.port_identity(id)?;
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        connection
            .session
            .gpio_renew(instance, id, expires_tick)
            .map_err(gpio_error)
    }

    pub(crate) fn write(&mut self, id: u32, request: GpioRunRequest) -> Result<(), ClientError> {
        if request.op_id == 0 {
            return Err(invalid_client("GPIO op_id must be positive"));
        }
        if request.steps.is_empty() {
            return Err(invalid_client("GPIO run requires at least one step"));
        }
        let (probe, instance) = self.port_identity(id)?;
        let (spi_hz, port_spi_instance) = {
            let port = self
                .ports
                .get(&id)
                .ok_or_else(|| invalid_client("unknown GPIO session"))?;
            (port.spi_hz, port.spi_instance)
        };
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        let caps = connection
            .caps
            .iter()
            .find(|caps| caps.instance == instance)
            .ok_or_else(|| invalid_client(format!("GPIO instance {instance} is unavailable")))?;
        if request.steps.len() > usize::from(caps.max_steps) {
            return Err(invalid_client("GPIO steps exceed the probe's capacity"));
        }

        let pin_mask = 1u32 << instance;
        let mut rising = request.rising;
        let mut falling = request.falling;
        let mut tx_data = Vec::new();
        let mut steps = Vec::with_capacity(request.steps.len());
        let mut uses_spi = false;
        for step in request.steps {
            let mut wire = GpioStep {
                kind: 0,
                mask: pin_mask,
                value: 0,
                arg: 0,
                timeout_us: 0,
            };
            match step {
                GpioStepRequest::Set { level, timeout_us } => {
                    wire.kind = 1;
                    wire.value = if level { pin_mask } else { 0 };
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::Sample { timeout_us } => {
                    wire.kind = 2;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::Delay {
                    duration_us,
                    timeout_us,
                } => {
                    wire.kind = 3;
                    wire.mask = 0;
                    wire.arg = duration_us;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::Pulse {
                    level,
                    duration_us,
                    timeout_us,
                } => {
                    wire.kind = 4;
                    wire.value = if level { pin_mask } else { 0 };
                    wire.arg = duration_us;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::WaitLevel {
                    level,
                    stable_us,
                    timeout_us,
                } => {
                    wire.kind = 5;
                    wire.value = if level { pin_mask } else { 0 };
                    wire.arg = stable_us;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::WaitEdge {
                    edge,
                    since,
                    timeout_us,
                } => {
                    wire.kind = 6;
                    wire.value = match edge {
                        GpioEdge::Rising => 1,
                        GpioEdge::Falling => 2,
                        GpioEdge::Either => 3,
                    };
                    rising |= matches!(edge, GpioEdge::Rising | GpioEdge::Either);
                    falling |= matches!(edge, GpioEdge::Falling | GpioEdge::Either);
                    wire.arg = since;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::DelayTicks { ticks, timeout_us } => {
                    wire.kind = 7;
                    wire.mask = 0;
                    wire.arg = ticks;
                    wire.timeout_us = timeout_us;
                }
                GpioStepRequest::SpiTx { cs, tx, timeout_us } => {
                    if spi_hz.is_none() {
                        return Err(invalid_client("spi_tx requires spi_hz when opening GPIO"));
                    }
                    wire.kind = 8;
                    wire.mask = match cs {
                        GpioChipSelect::Single => 3,
                        GpioChipSelect::Begin => 1,
                        GpioChipSelect::Continue => 0,
                        GpioChipSelect::End => 2,
                    };
                    wire.value = u32::try_from(tx_data.len()).map_err(|_| {
                        invalid_client("SPI data offset exceeds the GPIO request size")
                    })?;
                    wire.arg = u32::try_from(tx.len())
                        .map_err(|_| invalid_client("SPI data is too large"))?;
                    wire.timeout_us = timeout_us;
                    tx_data.extend_from_slice(&tx);
                    uses_spi = true;
                }
            }
            steps.push(wire);
        }
        if tx_data.len() > usize::from(caps.max_inline_tx) {
            return Err(invalid_client("SPI data exceed the GPIO IO capacity"));
        }
        let port = self
            .ports
            .get_mut(&id)
            .ok_or_else(|| invalid_client("unknown GPIO session"))?;
        let io = request.require_hw || steps.iter().any(|step| step.kind >= 7);
        connection
            .session
            .gpio_run(&GpioRun {
                instance,
                lease_id: id,
                op_id: request.op_id,
                timeout_us: request.timeout_us,
                rising_mask: if rising { pin_mask } else { 0 },
                falling_mask: if falling { pin_mask } else { 0 },
                debounce_us: request.debounce_us,
                steps: &steps,
                io,
                require_hw: request.require_hw,
                spi_instance: if uses_spi { port_spi_instance } else { 0 },
                tx_data: &tx_data,
            })
            .map_err(gpio_error)?;
        port.last_op = Some(request.op_id);
        Ok(())
    }

    pub(crate) fn result(
        &mut self,
        id: u32,
        op_id: u32,
        kind: u8,
        cursor: u16,
        max_records: u16,
    ) -> Result<GpioResult, ClientError> {
        let (probe, instance) = self.port_identity(id)?;
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        connection
            .session
            .gpio_result(instance, op_id, kind, cursor, max_records)
            .map_err(gpio_error)
    }

    pub(crate) fn cancel(&mut self, id: u32, op_id: u32) -> Result<(), ClientError> {
        let (probe, instance) = self.port_identity(id)?;
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        connection
            .session
            .gpio_cancel(instance, op_id)
            .map_err(gpio_error)
    }

    pub(crate) fn release(
        &mut self,
        id: u32,
        cancel_active: bool,
    ) -> Result<GpioReleaseReceipt, ClientError> {
        let (probe, instance) = self.port_identity(id)?;
        let (last_op, spi_hz, spi_instance) = {
            let port = self
                .ports
                .get(&id)
                .ok_or_else(|| invalid_client("unknown GPIO session"))?;
            (port.last_op, port.spi_hz, port.spi_instance)
        };
        let connection = self
            .connections
            .get_mut(&probe)
            .ok_or_else(|| invalid_client("GPIO control session is unavailable"))?;
        if cancel_active {
            if let Some(op_id) = last_op {
                connection
                    .session
                    .gpio_cancel(instance, op_id)
                    .map_err(gpio_error)?;
            }
        }
        let (cleanup, unconfirmed_mask) = connection
            .session
            .gpio_release(instance, id)
            .map_err(gpio_error)?;
        let mut spi_close_error = None;
        if cleanup == 0 && unconfirmed_mask == 0 {
            if spi_hz.is_some() {
                if let Err(error) = connection.session.spi_command(spi_instance, &[3]) {
                    spi_close_error = Some(gpio_error(error));
                }
            }
            self.ports.remove(&id);
            if !self.ports.values().any(|port| port.probe == probe) {
                self.connections.remove(&probe);
            }
        }
        if let Some(error) = spi_close_error {
            return Err(error);
        }
        Ok(GpioReleaseReceipt {
            cleanup,
            unconfirmed_mask,
        })
    }

    pub(crate) fn port_identity(&self, id: u32) -> Result<(String, u8), ClientError> {
        self.ports
            .get(&id)
            .map(|port| (port.probe.clone(), port.instance))
            .ok_or_else(|| invalid_client("unknown GPIO session"))
    }
}

fn invalid_client(message: impl Into<String>) -> ClientError {
    ClientError::InvalidArgument {
        message: message.into(),
    }
}

fn live_runtime<'a>(
    client: &'a RuntimeClient,
    operation: &str,
) -> Result<&'a LiveRuntime, ClientError> {
    match &client.backend {
        ClientBackend::Live(runtime) => Ok(runtime),
        #[cfg(unix)]
        ClientBackend::Daemon(_) => Err(ClientError::Daemon(DaemonError::NotImplemented {
            operation: operation.to_string(),
        })),
        ClientBackend::Mock { .. } => Err(ClientError::Daemon(DaemonError::NotImplemented {
            operation: operation.to_string(),
        })),
    }
}

fn open_control_session(runtime: &LiveRuntime, probe: &str) -> Result<Session, ClientError> {
    let (_, transport) = runtime
        .probe_for(probe)
        .map_err(|error| ClientError::Daemon(error.into()))?;
    let mut session = Session::new(Box::new(transport));
    session.init().map_err(gpio_error)?;
    Ok(session)
}

impl RuntimeClient {
    pub(crate) fn gpio_probe_for_session(&self, gpio_session: u32) -> Result<String, ClientError> {
        live_runtime(self, "gpio_probe_for_session")?
            .gpio_control
            .lock()
            .unwrap()
            .port_identity(gpio_session)
            .map(|(probe, _)| probe)
    }

    #[allow(deprecated)]
    pub fn gpio_capabilities(&self, probe: &str) -> Result<Vec<GpioCapabilities>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_capabilities",
                serde_json::json!({"probe": probe}),
            );
        }
        self.open_gpio_control(probe)?
            .gpio_capabilities()
            .map_err(gpio_error)
    }

    /// Lease one physical GPIO pin. All leases for a probe share one runtime-owned
    /// control session and remain valid until explicitly released.
    pub fn gpio_lease(
        &self,
        probe: &str,
        instance: u8,
        config: GpioLeaseConfig,
    ) -> Result<GpioLeaseReceipt, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_lease",
                serde_json::json!({
                    "probe": probe,
                    "instance": instance,
                    "config": config,
                }),
            );
        }
        let runtime = live_runtime(self, "gpio_lease")?;
        runtime
            .gpio_control
            .lock()
            .unwrap()
            .lease(probe, instance, config, || {
                open_control_session(runtime, probe)
            })
    }

    /// Reconfigure an existing pin lease while retaining its GPIO session ID.
    pub fn gpio_config(
        &self,
        gpio_session: u32,
        lease_ms: u32,
        mode: GpioPinMode,
        bias: GpioBias,
        initial: bool,
    ) -> Result<GpioLease, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_config",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "lease_ms": lease_ms,
                    "mode": mode,
                    "bias": bias,
                    "initial": initial,
                }),
            );
        }
        live_runtime(self, "gpio_config")?
            .gpio_control
            .lock()
            .unwrap()
            .config(gpio_session, lease_ms, mode, bias, initial)
    }

    pub fn gpio_read(&self, gpio_session: u32) -> Result<GpioSample, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_read",
                serde_json::json!({"gpio_session": gpio_session}),
            );
        }
        live_runtime(self, "gpio_read")?
            .gpio_control
            .lock()
            .unwrap()
            .read(gpio_session)
    }

    pub fn gpio_renew(
        &self,
        gpio_session: u32,
        expires_tick: u64,
    ) -> Result<(u64, u64), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_renew",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "expires_tick": expires_tick,
                }),
            );
        }
        live_runtime(self, "gpio_renew")?
            .gpio_control
            .lock()
            .unwrap()
            .renew(gpio_session, expires_tick)
    }

    pub fn gpio_write(
        &self,
        gpio_session: u32,
        request: GpioRunRequest,
    ) -> Result<(), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let _: serde_json::Value = crate::runtime_ext::daemon_rpc(
                client,
                "gpio_write",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "request": request,
                }),
            )?;
            return Ok(());
        }
        live_runtime(self, "gpio_write")?
            .gpio_control
            .lock()
            .unwrap()
            .write(gpio_session, request)
    }

    pub fn gpio_result(
        &self,
        gpio_session: u32,
        op_id: u32,
        kind: u8,
        cursor: u16,
        max_records: u16,
    ) -> Result<GpioResult, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_result",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "op_id": op_id,
                    "kind": kind,
                    "cursor": cursor,
                    "max_records": max_records,
                }),
            );
        }
        live_runtime(self, "gpio_result")?
            .gpio_control
            .lock()
            .unwrap()
            .result(gpio_session, op_id, kind, cursor, max_records)
    }

    pub fn gpio_cancel(&self, gpio_session: u32, op_id: u32) -> Result<(), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let _: serde_json::Value = crate::runtime_ext::daemon_rpc(
                client,
                "gpio_cancel",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "op_id": op_id,
                }),
            )?;
            return Ok(());
        }
        live_runtime(self, "gpio_cancel")?
            .gpio_control
            .lock()
            .unwrap()
            .cancel(gpio_session, op_id)
    }

    /// Release a pin lease. `cancel_active` acknowledges the last operation
    /// before releasing, matching the MCP `close` action.
    pub fn gpio_release(
        &self,
        gpio_session: u32,
        cancel_active: bool,
    ) -> Result<GpioReleaseReceipt, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_release",
                serde_json::json!({
                    "gpio_session": gpio_session,
                    "cancel_active": cancel_active,
                }),
            );
        }
        live_runtime(self, "gpio_release")?
            .gpio_control
            .lock()
            .unwrap()
            .release(gpio_session, cancel_active)
    }

    /// Use one control-only session for every requested instance. Each pin
    /// keeps an independent lease and, for timed work, an independent receipt.
    #[allow(deprecated)]
    pub fn gpio_measure(
        &self,
        probe: &str,
        instances: &[u8],
        bias: GpioBias,
        action: GpioAction,
    ) -> Result<Vec<GpioMeasurement>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return crate::runtime_ext::daemon_rpc(
                client,
                "gpio_measure",
                serde_json::json!({
                    "probe": probe,
                    "instances": instances,
                    "bias": bias,
                    "action": action,
                }),
            );
        }
        let mut session = self.open_gpio_control(probe)?;
        measure(&mut session, instances, bias, action).map_err(gpio_error)
    }
}

fn gpio_error(error: ProberError) -> ClientError {
    ClientError::Daemon(error.into())
}

fn invalid(reason: impl Into<String>) -> ProberError {
    ProberError::InvalidArgument {
        reason: reason.into(),
    }
}

pub(crate) fn measure(
    session: &mut Session,
    instances: &[u8],
    bias: GpioBias,
    action: GpioAction,
) -> Result<Vec<GpioMeasurement>, ProberError> {
    let caps = session.gpio_capabilities()?;
    if caps.is_empty() {
        return Err(ProberError::FirmwareError {
            status: FirmwareStatus::Unavailable,
            tunnel: probex_proto::TUNNEL_GPIO,
            opcode: 1,
            message: "probe does not advertise the GPIO/PIN v1.1 tunnel".into(),
        });
    }

    let duration = match action {
        GpioAction::Read => 0,
        GpioAction::Pulse { duration_us, .. } | GpioAction::Capture { duration_us, .. } => {
            duration_us
        }
    };
    let timeout_us = duration
        .checked_add(20_000)
        .ok_or_else(|| invalid("GPIO duration is too large"))?;
    let lease_ms = timeout_us.div_ceil(1000) + 1200;
    let mut seen = 0u32;
    let pins: Vec<_> = instances
        .iter()
        .map(|&id| {
            let pin = caps
                .iter()
                .find(|pin| pin.instance == id)
                .ok_or_else(|| invalid(format!("GPIO instance {id} is unavailable")))?;
            let mask = 1u32 << id;
            if seen & mask != 0 {
                return Err(invalid(format!(
                    "GPIO instance {id} was selected more than once"
                )));
            }
            seen |= mask;
            if timeout_us > pin.max_run_us || lease_ms > pin.max_lease_ms {
                return Err(invalid(format!(
                    "GPIO instance {id} cannot cover this operation duration"
                )));
            }
            match action {
                GpioAction::Read if pin.pin.caps & 1 == 0 => {
                    return Err(invalid(format!(
                        "GPIO instance {id} does not support input"
                    )))
                }
                GpioAction::Pulse { open_drain, .. } => {
                    let output = if open_drain { 4 } else { 2 };
                    if pin.pin.caps & output == 0
                        || pin.min_pulse_us == 0
                        || duration < pin.min_pulse_us
                    {
                        return Err(invalid(format!(
                            "GPIO instance {id} cannot produce the requested pulse"
                        )));
                    }
                }
                GpioAction::Capture {
                    rising,
                    falling,
                    debounce_us,
                    ..
                } => {
                    if pin.edge_slots == 0
                        || pin.pin.caps & 0x40 == 0
                        || (!rising && !falling)
                        || duration == 0
                        || debounce_us >= duration
                    {
                        return Err(invalid(format!(
                            "GPIO instance {id} cannot capture with the requested settings"
                        )));
                    }
                }
                _ => {}
            }
            Ok(pin)
        })
        .collect::<Result<_, _>>()?;
    if pins.is_empty() {
        return Err(invalid("select at least one GPIO instance"));
    }

    let mut acquired = Vec::new();
    let mut submitted = Vec::new();
    let outcome = (|| {
        let (mode, initial) = match action {
            GpioAction::Pulse {
                high, open_drain, ..
            } => (if open_drain { 2 } else { 1 }, !high),
            _ => (0, false),
        };
        let mut reports = Vec::with_capacity(pins.len());
        for pin in &pins {
            let instance = pin.instance;
            session.gpio_acquire(
                instance,
                LEASE_ID,
                lease_ms,
                GpioLineConfig {
                    mode,
                    bias: bias.wire(),
                    initial,
                },
            )?;
            acquired.push(instance);
            let initial = session.gpio_read(instance, LEASE_ID, 1 << instance)?;
            reports.push(GpioMeasurement {
                instance,
                pin: pin.pin.name.clone(),
                timebase_hz: pin.timebase_hz,
                initial,
                final_sample: None,
                result: None,
                edges: Vec::new(),
            });
        }
        if matches!(action, GpioAction::Read) {
            return Ok(reports);
        }

        for report in &reports {
            let instance = report.instance;
            let mask = 1 << instance;
            let (kind, step_mask, value, rising, falling, debounce_us) = match action {
                GpioAction::Pulse { high, .. } => (4, mask, if high { mask } else { 0 }, 0, 0, 0),
                GpioAction::Capture {
                    rising,
                    falling,
                    debounce_us,
                    ..
                } => (
                    3,
                    0,
                    0,
                    if rising { mask } else { 0 },
                    if falling { mask } else { 0 },
                    debounce_us,
                ),
                GpioAction::Read => unreachable!(),
            };
            let steps = [GpioStep {
                kind,
                mask: step_mask,
                value,
                arg: duration,
                timeout_us: 0,
            }];
            session.gpio_run(&GpioRun {
                instance,
                lease_id: LEASE_ID,
                op_id: OP_ID,
                timeout_us,
                rising_mask: rising,
                falling_mask: falling,
                debounce_us,
                steps: &steps,
                io: false,
                require_hw: false,
                spi_instance: 0,
                tx_data: &[],
            })?;
            submitted.push(instance);
        }

        let deadline = Instant::now()
            + Duration::from_micros(u64::from(timeout_us))
            + Duration::from_millis(600);
        for report in &mut reports {
            let instance = report.instance;
            let terminal = loop {
                let receipt = session.gpio_result(instance, OP_ID, 0, 0, 1)?;
                if receipt.state == 2 {
                    break receipt;
                }
                if Instant::now() >= deadline {
                    return Err(ProberError::FirmwareError {
                        status: FirmwareStatus::Timeout,
                        tunnel: probex_proto::TUNNEL_GPIO,
                        opcode: 0x11,
                        message: format!("GPIO instance {instance} did not finish"),
                    });
                }
                std::thread::sleep(Duration::from_millis(2));
            };
            let mut cursor = 0;
            while cursor < terminal.edge_records {
                let page = session.gpio_result(instance, OP_ID, 1, cursor, 64)?;
                if page.next_cursor <= cursor {
                    return Err(ProberError::Protocol(
                        "GPIO edge pagination made no progress".into(),
                    ));
                }
                cursor = page.next_cursor;
                report.edges.extend(page.records);
            }
            if terminal.primary == 0 && terminal.cleanup == 0 {
                report.final_sample = Some(session.gpio_read(instance, LEASE_ID, 1 << instance)?);
            }
            report.result = Some(terminal);
        }
        Ok(reports)
    })();

    if outcome.is_err() {
        for instance in submitted {
            // This can also acknowledge an operation that had already ended.
            let _ = session.gpio_cancel(instance, OP_ID);
        }
    }
    let mut cleanup = Ok(());
    for instance in acquired {
        let deadline = Instant::now() + Duration::from_millis(100);
        let release = loop {
            match session.gpio_release(instance, LEASE_ID) {
                Ok((0, 0)) => break Ok(()),
                Ok((status, unconfirmed)) => break Err(ProberError::Protocol(format!(
                    "GPIO instance {instance} cleanup returned {status}, unconfirmed mask {unconfirmed:#x}"
                ))),
                Err(ProberError::FirmwareError { status: FirmwareStatus::Busy, .. })
                    if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
                Err(error) => break Err(error),
            }
        };
        cleanup = cleanup.and(release);
    }
    outcome.and_then(|reports| cleanup.map(|()| reports))
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_core::{TransportError, TunnelTransport};
    use probex_proto::TUNNEL_GPIO;

    #[derive(Default)]
    struct Wire {
        leases: [u32; 2],
    }

    impl TunnelTransport for Wire {
        fn exchange(&mut self, tunnel: u8, b: &[u8]) -> Result<Vec<u8>, TransportError> {
            assert_eq!(tunnel, 0);
            match b[0] {
                1 => Ok(vec![
                    1, 0, 2, 0, 0, 0xf4, 0x1f, 0, 0, 0, 0, 0x40, 0x42, 0x0f, 0,
                ]),
                2 => Ok(vec![2, 0, 1, TUNNEL_GPIO, 1, 1]),
                _ => panic!("unexpected control request {b:?}"),
            }
        }

        fn exchange_instance(
            &mut self,
            tunnel: u8,
            instance: u8,
            b: &[u8],
        ) -> Result<Vec<u8>, TransportError> {
            assert_eq!(tunnel, TUNNEL_GPIO);
            let mask = 1u32 << instance;
            let lease = &mut self.leases[usize::from(instance)];
            let mut reply = vec![b[0], 0];
            match b[0] {
                1 => {
                    let mut payload = [0u8; 28];
                    payload[..4].copy_from_slice(&mask.to_le_bytes());
                    payload[4] = 4;
                    payload[24] = 3;
                    reply.extend(payload);
                }
                2 => {
                    let name = if instance == 0 { b"PA27" } else { b"PA28" };
                    let mut line = [0u8; 16];
                    line[0] = instance;
                    line[1] = 0x7f;
                    line[14] = 4;
                    assert_eq!(b, [2]);
                    reply.extend(line);
                    reply.extend(name);
                }
                3 => {
                    assert_eq!(b.len(), 13);
                    assert_eq!(b[9..13], [1, 0, 0, 0]);
                    assert_eq!(*lease, 0);
                    *lease = u32::from_le_bytes(b[1..5].try_into().unwrap());
                    reply.extend(lease.to_le_bytes());
                    reply.extend(mask.to_le_bytes());
                    reply.extend([0; 16]);
                }
                5 => {
                    assert_eq!(b[1..5], lease.to_le_bytes());
                    *lease = 0;
                    reply.extend([0; 8]);
                }
                6 => {
                    assert_ne!(*lease, 0);
                    assert_eq!(b[1..5], lease.to_le_bytes());
                    assert_eq!(b[5..9], mask.to_le_bytes());
                    reply.extend([0; 8]);
                    for value in [mask, 0, mask, mask] {
                        reply.extend(value.to_le_bytes());
                    }
                }
                7 => reply.extend([0xff, 0, 0, 0, 0, 4, 0, 0]),
                0x10 => {
                    assert_eq!(b[1..5], lease.to_le_bytes());
                    assert_eq!(b[33..37], mask.to_le_bytes());
                    reply.extend(&b[5..9]);
                }
                0x12 => {}
                _ => panic!("unexpected GPIO request {b:?}"),
            }
            Ok(reply)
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

    fn store_with_session() -> GpioControlStore {
        let mut session = Session::new(Box::new(Wire::default()));
        session.init().unwrap();
        let caps = session.gpio_capabilities().unwrap();
        let mut store = GpioControlStore::default();
        store
            .connections
            .insert("mock".into(), GpioConnection { session, caps });
        store
    }

    fn config() -> GpioLeaseConfig {
        GpioLeaseConfig {
            lease_ms: 5000,
            mode: GpioPinMode::PushPull,
            bias: GpioBias::None,
            initial: false,
            spi: None,
        }
    }

    #[test]
    fn gpio_instances_share_runtime_connection_and_keep_independent_leases() {
        let mut store = store_with_session();
        let a = store.lease("mock", 0, config(), || unreachable!()).unwrap();
        let b = store.lease("mock", 1, config(), || unreachable!()).unwrap();
        assert_ne!(a.gpio_session, b.gpio_session);
        assert_eq!(store.connections.len(), 1);

        for (id, mask) in [(&a, 1), (&b, 2)] {
            store
                .write(
                    id.gpio_session,
                    GpioRunRequest {
                        op_id: 1,
                        timeout_us: 1000,
                        rising: false,
                        falling: false,
                        debounce_us: 0,
                        steps: vec![GpioStepRequest::Set {
                            level: true,
                            timeout_us: 0,
                        }],
                        require_hw: false,
                    },
                )
                .unwrap();
            assert_eq!(store.read(id.gpio_session).unwrap().sampled_high, mask);
        }
        store.release(a.gpio_session, true).unwrap();
        assert_eq!(store.read(b.gpio_session).unwrap().sampled_high, 2);
        let again = store.lease("mock", 0, config(), || unreachable!()).unwrap();
        assert_ne!(again.gpio_session, a.gpio_session);
        store.release(b.gpio_session, true).unwrap();
        store.release(again.gpio_session, true).unwrap();
        assert!(store.connections.is_empty());
    }

    #[test]
    fn gpio_run_compiles_physical_levels_for_the_leased_pin() {
        let mut store = store_with_session();
        let lease = store.lease("mock", 1, config(), || unreachable!()).unwrap();
        store
            .write(
                lease.gpio_session,
                GpioRunRequest {
                    op_id: 9,
                    timeout_us: 2000,
                    rising: false,
                    falling: false,
                    debounce_us: 0,
                    steps: vec![
                        GpioStepRequest::Set {
                            level: true,
                            timeout_us: 10,
                        },
                        GpioStepRequest::Sample { timeout_us: 0 },
                    ],
                    require_hw: false,
                },
            )
            .unwrap();
        assert_eq!(store.ports[&lease.gpio_session].last_op, Some(9));
    }
}
