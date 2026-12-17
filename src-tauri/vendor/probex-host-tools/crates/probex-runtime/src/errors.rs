// SPDX-License-Identifier: BSD-3-Clause

//! Session error types for the in-process direct-USB runtime.

use probex_proto::{DaemonError, SessionId};
use thiserror::Error;

/// Session-specific runtime errors.
#[derive(Debug, Error)]
pub enum SessionError {
    #[error("Session {0:?} not found")]
    NotFound(SessionId),

    #[error("Probe {probe} not found or unavailable")]
    ProbeNotFound { probe: String },

    #[error("More than one probe matched ({candidates}); use a BUS:ADDR handle")]
    ProbeAmbiguous { candidates: String },

    #[error("Attach failed: {reason}")]
    AttachFailed { reason: String },

    #[error("Session engine channel closed")]
    ChannelClosed,

    #[error("Invalid RTT channel: {0} (must be 0-15)")]
    InvalidRttChannel(u8),

    #[error("Flash transaction failed: {reason}")]
    FlashFailed { reason: String },

    #[error(transparent)]
    Core(probex_core::ProberError),
}

pub(crate) fn continuous_capture_busy() -> SessionError {
    SessionError::Core(probex_core::ProberError::FirmwareError {
        status: probex_core::FirmwareStatus::Busy,
        tunnel: 3,
        opcode: 0x0f,
        message: "stop the continuous Arm capture before issuing another command on this session"
            .into(),
    })
}

impl From<probex_core::ProberError> for SessionError {
    fn from(error: probex_core::ProberError) -> Self {
        use probex_core::ProberError;
        match error {
            ProberError::NotFound(probe) => SessionError::ProbeNotFound { probe },
            ProberError::AutoScanNotFound => SessionError::ProbeNotFound {
                probe: "auto".to_string(),
            },
            other => SessionError::Core(other),
        }
    }
}

impl From<probex_core::TransportError> for SessionError {
    fn from(error: probex_core::TransportError) -> Self {
        use probex_core::TransportError;
        match error {
            TransportError::NotFound(probe) => SessionError::ProbeNotFound { probe },
            TransportError::AutoScanNotFound => SessionError::ProbeNotFound {
                probe: "auto".to_string(),
            },
            other => SessionError::Core(probex_core::ProberError::from(other)),
        }
    }
}

impl From<SessionError> for DaemonError {
    fn from(error: SessionError) -> Self {
        match error {
            SessionError::NotFound(session) => DaemonError::SessionNotFound { session: session.0 },
            SessionError::ProbeNotFound { probe } => DaemonError::ProbeNotFound { probe },
            SessionError::ProbeAmbiguous { candidates } => {
                DaemonError::ProbeAmbiguous { candidates }
            }
            SessionError::AttachFailed { reason } => DaemonError::AttachFailed { reason },
            SessionError::ChannelClosed => DaemonError::ChannelClosed,
            SessionError::InvalidRttChannel(channel) => DaemonError::InvalidRttChannel { channel },
            SessionError::FlashFailed { reason } => DaemonError::FlashFailed { reason },
            SessionError::Core(error) => error.into(),
        }
    }
}
