// SPDX-License-Identifier: BSD-3-Clause

use clap::{Subcommand, ValueEnum};
use probex_runtime::{GpioAction, GpioBias, RuntimeClient};

use crate::exit::{Exit, Failure};

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, ValueEnum)]
pub enum Bias {
    #[default]
    None,
    PullUp,
    PullDown,
}

impl From<Bias> for GpioBias {
    fn from(value: Bias) -> Self {
        match value {
            Bias::None => Self::None,
            Bias::PullUp => Self::PullUp,
            Bias::PullDown => Self::PullDown,
        }
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, ValueEnum)]
pub enum Edge {
    Rising,
    Falling,
    Both,
}

#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum Gpio {
    /// List the probe's numbered, single-pin GPIO instances.
    Capabilities,
    /// Read physical pin levels.
    Read {
        /// GPIO instance. Repeat to use more than one pin on the same connection.
        #[arg(long, required = true, value_parser = clap::value_parser!(u8).range(0..32))]
        instance: Vec<u8>,
        #[arg(long, value_enum, default_value = "none")]
        bias: Bias,
    },
    /// Drive a physical level for a timed pulse, then release the pin.
    Pulse {
        #[arg(long, required = true, value_parser = clap::value_parser!(u8).range(0..32))]
        instance: Vec<u8>,
        #[arg(long, value_parser = clap::value_parser!(u8).range(0..=1))]
        level: u8,
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
        duration_us: u32,
        #[arg(long)]
        open_drain: bool,
        #[arg(long, value_enum, default_value = "none")]
        bias: Bias,
    },
    /// Capture timestamped input edges for a bounded interval.
    Capture {
        #[arg(long, required = true, value_parser = clap::value_parser!(u8).range(0..32))]
        instance: Vec<u8>,
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
        duration_us: u32,
        #[arg(long, value_enum, default_value = "both")]
        edge: Edge,
        #[arg(long, default_value_t = 0)]
        debounce_us: u32,
        #[arg(long, value_enum, default_value = "none")]
        bias: Bias,
    },
}

pub fn run(client: &RuntimeClient, probe: &str, action: Gpio) -> Result<(), Failure> {
    let (instances, bias, action) = match action {
        Gpio::Capabilities => return json(&client.gpio_capabilities(probe)?),
        Gpio::Read { instance, bias } => (instance, bias, GpioAction::Read),
        Gpio::Pulse {
            instance,
            level,
            duration_us,
            open_drain,
            bias,
        } => (
            instance,
            bias,
            GpioAction::Pulse {
                duration_us,
                high: level == 1,
                open_drain,
            },
        ),
        Gpio::Capture {
            instance,
            duration_us,
            edge,
            debounce_us,
            bias,
        } => (
            instance,
            bias,
            GpioAction::Capture {
                duration_us,
                rising: edge != Edge::Falling,
                falling: edge != Edge::Rising,
                debounce_us,
            },
        ),
    };
    let reports = client.gpio_measure(probe, &instances, bias.into(), action)?;
    json(&reports)?;
    if let Some((report, result)) = reports.iter().find_map(|report| {
        report
            .result
            .as_ref()
            .filter(|result| result.primary != 0 || result.cleanup != 0)
            .map(|result| (report, result))
    }) {
        return Err(Failure {
            exit: Exit::Refused,
            message: format!(
                "GPIO instance {} returned primary status {} and cleanup status {}",
                report.instance, result.primary, result.cleanup,
            ),
        });
    }
    Ok(())
}

fn json(value: &impl serde::Serialize) -> Result<(), Failure> {
    crate::outln!(
        "{}",
        serde_json::to_string_pretty(value).map_err(|e| Failure::from(
            probex_proto::ClientError::SerializationError {
                message: e.to_string()
            },
        ))?
    );
    Ok(())
}
