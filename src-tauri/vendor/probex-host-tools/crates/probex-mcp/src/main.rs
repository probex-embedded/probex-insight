// SPDX-License-Identifier: BSD-3-Clause

use std::io;

use clap::{Parser, ValueEnum};
use probex_mcp::{McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{AddressRange, AgentSafetyPolicy, DaemonPolicy};
use probex_runtime::RuntimeClient;
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    name = "probex-mcp",
    version = probex_proto::host_version(env!("CARGO_PKG_VERSION")),
    about = "Model Context Protocol (MCP) stdio server for ProbeX direct-USB debugging, RTT, periodic region sampling, ARM/RISC-V, and raw JTAG/cJTAG"
)]
struct Cli {
    /// Print a ready-to-merge stdio mcpServers JSON entry, then exit without opening USB.
    #[arg(long, conflicts_with_all = ["auth_token", "bind", "port"])]
    print_config: bool,

    /// Default probe USB serial number, BUS:ADDR handle, or `any` for a single probe.
    #[arg(long, default_value = "any")]
    probe: String,

    /// Daemon selection: auto, required, off, or an explicit Unix socket path.
    #[arg(long, default_value = "auto")]
    daemon: String,

    /// Block every mutating probe tool.
    #[arg(long)]
    readonly: bool,

    /// Explicitly allow Agent power control within `--max-voltage-mv`.
    #[arg(long)]
    allow_power_control: bool,

    #[arg(long, default_value_t = 3300)]
    max_voltage_mv: u16,

    /// Explicitly allow Agent bootloader entry.
    #[arg(long)]
    allow_bootloader: bool,

    /// Explicitly allow whole-chip erase.
    #[arg(long)]
    allow_erase_chip: bool,

    /// Allowed flash interval START..END; repeatable. `none` denies all ranges.
    #[arg(long = "allow-flash-range")]
    allow_flash_ranges: Vec<String>,

    /// Allowed root for ELF/SVD/flash artifacts.
    #[arg(long = "allow-artifact-root")]
    allow_artifact_roots: Vec<PathBuf>,

    /// Allow artifact paths anywhere on the local filesystem.
    #[arg(long)]
    allow_any_path: bool,

    /// Toolset visibility: debug (focused debug/flash/symbols), core (hides raw wire tools), or full.
    #[arg(long, value_enum, default_value_t = ToolsetArg::Full)]
    toolset: ToolsetArg,

    /// Lock the startup --toolset against runtime expansion via probex_session_manage.
    #[arg(long)]
    lock_toolset: bool,

    #[arg(long, value_enum, default_value_t = ResponseTextArg::Summary)]
    response_text: ResponseTextArg,

    #[arg(long, value_enum, default_value_t = TransportArg::Stdio)]
    transport: TransportArg,

    #[arg(long, default_value = "127.0.0.1")]
    bind: String,

    #[arg(long, default_value_t = 8765)]
    port: u16,

    #[arg(long)]
    auth_token: Option<String>,
}

#[derive(Clone, Copy, ValueEnum)]
enum TransportArg {
    Stdio,
    Http,
}

#[derive(Clone, Copy, ValueEnum)]
enum ToolsetArg {
    Debug,
    Core,
    Full,
}

#[derive(Clone, Copy, ValueEnum)]
enum ResponseTextArg {
    Summary,
    FullJson,
}

fn main() {
    let cli = Cli::parse();
    let policy = match policy_from_cli(&cli) {
        Ok(policy) => policy,
        Err(message) => {
            eprintln!("probex-mcp: {message}");
            std::process::exit(2);
        }
    };
    let daemon_policy = match cli.daemon.as_str() {
        "auto" => DaemonPolicy::Auto,
        "required" => DaemonPolicy::Required,
        "off" => DaemonPolicy::Disabled,
        path if !path.trim().is_empty() => DaemonPolicy::Endpoint(PathBuf::from(path)),
        _ => {
            eprintln!("probex-mcp: --daemon must not be empty");
            std::process::exit(2);
        }
    };
    if cli.print_config {
        if let Err(message) = print_config(&cli) {
            eprintln!("probex-mcp: {message}");
            std::process::exit(2);
        }
        return;
    }
    let client = match RuntimeClient::open_with_policy(daemon_policy.clone()) {
        Ok(client) => client,
        Err(error) => {
            eprintln!("probex-mcp: daemon connection failed: {error}");
            std::process::exit(1);
        }
    };
    let ctx = McpContext::new(client, cli.probe)
        .with_daemon_policy(daemon_policy.clone())
        .with_policy(
            policy,
            match cli.toolset {
                ToolsetArg::Debug => Toolset::Debug,
                ToolsetArg::Core => Toolset::Core,
                ToolsetArg::Full => Toolset::Full,
            },
            match cli.response_text {
                ResponseTextArg::Summary => ResponseTextMode::Summary,
                ResponseTextArg::FullJson => ResponseTextMode::FullJson,
            },
        )
        .with_locked_toolset(cli.lock_toolset);
    let mut server = McpServer::new(ctx);
    match cli.transport {
        TransportArg::Stdio => {
            let stdout = io::stdout();
            let writer = stdout.lock();
            if let Err(err) = server.run_stdio_interactive(writer) {
                if err.kind() == io::ErrorKind::BrokenPipe {
                    return;
                }
                eprintln!("probex-mcp stdio error: {err}");
                std::process::exit(1);
            }
        }
        TransportArg::Http => {
            if let Err(message) = validate_http_args(&cli.bind, cli.auth_token.as_deref()) {
                eprintln!("probex-mcp: {message}");
                std::process::exit(2);
            }
            #[cfg(feature = "http")]
            {
                if let Err(error) = probex_mcp::http::run_http(
                    &mut server,
                    &cli.bind,
                    cli.port,
                    cli.auth_token.as_deref(),
                ) {
                    eprintln!("probex-mcp http error: {error}");
                    std::process::exit(1);
                }
            }
            #[cfg(not(feature = "http"))]
            {
                eprintln!("probex-mcp: HTTP transport requires --features http");
                std::process::exit(2);
            }
        }
    }
}

fn print_config(cli: &Cli) -> Result<(), String> {
    if !matches!(cli.transport, TransportArg::Stdio) {
        return Err("--print-config requires stdio transport".into());
    }
    if cli
        .allow_artifact_roots
        .iter()
        .any(|path| !path.is_absolute())
    {
        return Err(
            "Use an absolute --allow-artifact-root so the IDE can start in any directory".into(),
        );
    }
    let command = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut args = std::env::args_os()
        .skip(1)
        .filter(|arg| arg != "--print-config")
        .map(|arg| {
            arg.into_string()
                .map_err(|_| "MCP arguments must be valid Unicode")
        })
        .collect::<Result<Vec<_>, _>>()?;
    // Pin the same artifact scope even when the IDE changes working directory.
    if !cli.allow_any_path && cli.allow_artifact_roots.is_empty() {
        args.push("--allow-artifact-root".into());
        args.push(
            std::env::current_dir()
                .map_err(|e| e.to_string())?
                .into_os_string()
                .into_string()
                .map_err(|_| "Use a Unicode project directory")?,
        );
    }
    let command = command.to_str().ok_or("Use a Unicode installation path")?;
    let config = serde_json::json!({"mcpServers": {"probex": {"command": command, "args": args}}});
    println!(
        "{}",
        serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn validate_http_args(bind: &str, auth_token: Option<&str>) -> Result<(), String> {
    if auth_token.is_some_and(str::is_empty) {
        return Err("--auth-token must not be empty".into());
    }
    let loopback = matches!(bind, "127.0.0.1" | "::1" | "localhost");
    if !loopback && auth_token.is_none() {
        return Err("--auth-token is required when binding HTTP to a non-loopback address".into());
    }
    Ok(())
}

fn policy_from_cli(cli: &Cli) -> Result<AgentSafetyPolicy, String> {
    if cli.max_voltage_mv > 5000 {
        return Err("--max-voltage-mv must be <= 5000".into());
    }
    let mut allowed_flash_ranges = None;
    if !cli.allow_flash_ranges.is_empty() {
        let mut ranges = Vec::new();
        for value in &cli.allow_flash_ranges {
            if value.eq_ignore_ascii_case("none") {
                if cli.allow_flash_ranges.len() != 1 {
                    return Err("'none' cannot be combined with other flash ranges".into());
                }
                return Ok(AgentSafetyPolicy {
                    read_only: cli.readonly,
                    allow_power_control: cli.allow_power_control,
                    max_voltage_mv: cli.max_voltage_mv,
                    allow_bootloader: cli.allow_bootloader,
                    allow_erase_chip: cli.allow_erase_chip,
                    allowed_flash_ranges: Some(Vec::new()),
                    allowed_artifact_roots: artifact_roots(cli),
                });
            }
            ranges.push(parse_range(value)?);
        }
        allowed_flash_ranges = Some(ranges);
    }
    Ok(AgentSafetyPolicy {
        read_only: cli.readonly,
        allow_power_control: cli.allow_power_control,
        max_voltage_mv: cli.max_voltage_mv,
        allow_bootloader: cli.allow_bootloader,
        allow_erase_chip: cli.allow_erase_chip,
        allowed_flash_ranges,
        allowed_artifact_roots: artifact_roots(cli),
    })
}

fn artifact_roots(cli: &Cli) -> Vec<PathBuf> {
    if cli.allow_any_path {
        vec![PathBuf::from("/")]
    } else if cli.allow_artifact_roots.is_empty() {
        vec![std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))]
    } else {
        cli.allow_artifact_roots.clone()
    }
}

fn parse_range(value: &str) -> Result<AddressRange, String> {
    let (start, end) = value
        .split_once("..")
        .ok_or_else(|| format!("invalid flash range '{value}', expected START..END"))?;
    let parse = |text: &str| -> Result<u64, String> {
        let text = text.trim();
        if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
            u64::from_str_radix(hex, 16).map_err(|_| format!("invalid address '{text}'"))
        } else {
            text.parse()
                .map_err(|_| format!("invalid address '{text}'"))
        }
    };
    let start = parse(start)?;
    let end = parse(end)?;
    if start >= end {
        return Err(format!("flash range '{value}' must have START < END"));
    }
    Ok(AddressRange { start, end })
}

#[cfg(test)]
mod tests {
    use super::validate_http_args;

    #[test]
    fn http_transport_rejects_empty_or_missing_non_loopback_tokens() {
        assert!(validate_http_args("127.0.0.1", Some("")).is_err());
        assert!(validate_http_args("0.0.0.0", None).is_err());
        assert!(validate_http_args("0.0.0.0", Some("secret")).is_ok());
        assert!(validate_http_args("127.0.0.1", None).is_ok());
    }
}
