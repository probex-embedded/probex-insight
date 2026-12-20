// SPDX-License-Identifier: BSD-3-Clause

#[cfg(unix)]
mod unix_impl {
    use std::fs::File;
    use std::io::{self, IsTerminal};
    use std::os::fd::FromRawFd;
    use std::path::PathBuf;
    use std::thread;
    use std::time::Duration;

    use super::policy::load_daemon_policy;
    use probex_proto::BootstrapMode;
    use probex_runtime::daemon::RuntimeService;
    use probex_runtime::ipc::auth::{
        acquire_instance_lock, default_endpoint, default_runtime_dir, peer_credentials,
        random_challenge, validate_bootstrap_fd, AgentToken, BootstrapFdKind,
    };
    use probex_runtime::ipc::transport_unix::{
        bind_listener, serve_bootstrap_file, serve_connection, wait_for_connection,
        ConnectionContext,
    };
    use probex_runtime::RuntimeClient;

    #[derive(Debug)]
    struct Options {
        endpoint: PathBuf,
        policy_path: PathBuf,
        human_bootstrap_fd: Option<i32>,
    }

    struct DaemonFiles {
        endpoint: PathBuf,
        token: PathBuf,
    }

    impl Drop for DaemonFiles {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.endpoint);
            let _ = std::fs::remove_file(&self.token);
        }
    }

    pub(crate) fn main() {
        if let Err(error) = run() {
            eprintln!("probexd: {error}");
            std::process::exit(1);
        }
    }

    fn run() -> Result<(), Box<dyn std::error::Error>> {
        let options = parse_options()?;
        let runtime_dir = default_runtime_dir();
        probex_runtime::ipc::auth::ensure_runtime_dir(&runtime_dir)?;
        let _lock = acquire_instance_lock(&runtime_dir.join("probexd.lock"))?;
        let bootstrap = options
            .human_bootstrap_fd
            .map(validate_bootstrap)
            .transpose()?;
        let daemon_policy = load_daemon_policy(&options.policy_path)?;
        if bootstrap.is_some() && !daemon_policy.allow_adhoc_human_bootstrap {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "human bootstrap is disabled by daemon-policy.toml",
            )
            .into());
        }

        let token_path = runtime_dir.join("agent.token");
        let token = AgentToken::write_new(&token_path)?;
        let listener = bind_listener(&options.endpoint).inspect_err(|_| {
            let _ = std::fs::remove_file(&token_path);
        })?;
        let files = DaemonFiles {
            endpoint: options.endpoint.clone(),
            token: token_path,
        };
        listener.set_nonblocking(true)?;
        let service = RuntimeService::new(RuntimeClient::open(), daemon_policy.agent);
        let shutdown = service.clone();
        ctrlc::set_handler(move || {
            if let Err(err) = shutdown.request_shutdown(false, probex_proto::PrincipalRole::Human) {
                eprintln!("probexd: {err}");
            }
        })?;
        let bootstrap_mode = if bootstrap.is_some() {
            BootstrapMode::ManagedPipe
        } else {
            BootstrapMode::Service
        };
        let bootstrap_peer_pid = bootstrap.as_ref().and_then(|bootstrap| bootstrap.peer_pid);
        let human_challenge = if bootstrap.is_none()
            && std::io::stdin().is_terminal()
            && std::io::stderr().is_terminal()
        {
            let challenge = random_challenge()?;
            eprintln!("probexd Human TTY challenge: {challenge}");
            Some(challenge)
        } else {
            None
        };

        if let Some(bootstrap) = bootstrap {
            let context = ConnectionContext {
                service: service.clone(),
                agent_token: Some(token.clone()),
                human_bootstrap: true,
                bootstrap_peer_pid,
                bootstrap_mode: BootstrapMode::ManagedPipe,
                human_challenge: None,
            };
            thread::spawn(move || {
                if let Err(error) = serve_bootstrap_file(bootstrap.file, context) {
                    eprintln!("probexd: Human bootstrap connection ended: {error}");
                }
            });
        }

        while !service.shutdown_requested() {
            match listener.accept() {
                Ok((stream, _)) => {
                    let context = ConnectionContext {
                        service: service.clone(),
                        agent_token: Some(token.clone()),
                        human_bootstrap: false,
                        bootstrap_peer_pid,
                        bootstrap_mode: bootstrap_mode.clone(),
                        human_challenge: human_challenge.clone(),
                    };
                    thread::spawn(move || {
                        if let Err(error) = serve_connection(stream, context) {
                            if !matches!(
                                error.kind(),
                                io::ErrorKind::UnexpectedEof
                                    | io::ErrorKind::BrokenPipe
                                    | io::ErrorKind::ConnectionReset
                            ) {
                                eprintln!("probexd: connection ended: {error}");
                            }
                        }
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    // Wake immediately on connect, with a bounded shutdown check.
                    wait_for_connection(&listener, Duration::from_millis(200))?;
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            }
        }
        drop(files);
        Ok(())
    }

    struct BootstrapState {
        file: File,
        peer_pid: Option<u32>,
    }

    fn validate_bootstrap(fd: i32) -> io::Result<BootstrapState> {
        match validate_bootstrap_fd(fd)? {
            BootstrapFdKind::Pipe => {}
            BootstrapFdKind::Socket => {}
        }
        let peer_pid = peer_credentials(fd).ok().and_then(|peer| peer.pid);
        let file = unsafe { File::from_raw_fd(fd) };
        Ok(BootstrapState { file, peer_pid })
    }

    fn parse_options() -> Result<Options, Box<dyn std::error::Error>> {
        let mut endpoint = default_endpoint();
        let mut policy_path = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
            .unwrap_or_else(|| PathBuf::from("."))
            .join("ProbeX")
            .join("daemon-policy.toml");
        let mut human_bootstrap_fd = None;
        let mut args = std::env::args().skip(1);
        while let Some(argument) = args.next() {
            match argument.as_str() {
                "--endpoint" => {
                    endpoint = args.next().ok_or("--endpoint requires a path")?.into();
                }
                "--policy" => {
                    policy_path = args.next().ok_or("--policy requires a path")?.into();
                    if !policy_path.is_file() {
                        return Err(
                            format!("Cannot open policy file {}", policy_path.display()).into()
                        );
                    }
                }
                "--human-bootstrap-fd" => {
                    human_bootstrap_fd = Some(
                        args.next()
                            .ok_or("--human-bootstrap-fd requires a descriptor")?
                            .parse()?,
                    );
                }
                "--version" => {
                    println!(
                        "probexd {}",
                        probex_proto::host_version(env!("CARGO_PKG_VERSION"))
                    );
                    std::process::exit(0);
                }
                "--help" | "-h" => {
                    println!("probexd [--endpoint PATH] [--policy PATH] [--human-bootstrap-fd FD]");
                    std::process::exit(0);
                }
                other => return Err(format!("unknown argument {other}").into()),
            }
        }
        Ok(Options {
            endpoint,
            policy_path,
            human_bootstrap_fd,
        })
    }
}

#[cfg(unix)]
fn main() {
    unix_impl::main();
}

#[cfg(not(unix))]
fn main() {
    eprintln!("probexd: Unix-domain IPC is required on this build");
    std::process::exit(1);
}

#[cfg(unix)]
mod policy {
    use probex_proto::AgentSafetyPolicy;
    use std::{
        io,
        path::{Path, PathBuf},
    };
    #[derive(Debug)]
    pub(super) struct DaemonPolicy {
        pub(super) allow_adhoc_human_bootstrap: bool,
        pub(super) agent: AgentSafetyPolicy,
    }

    impl Default for DaemonPolicy {
        fn default() -> Self {
            Self {
                allow_adhoc_human_bootstrap: true,
                agent: AgentSafetyPolicy::default(),
            }
        }
    }

    pub(super) fn load_daemon_policy(path: &Path) -> io::Result<DaemonPolicy> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(DaemonPolicy::default())
            }
            Err(error) => return Err(error),
        };
        let mut policy = DaemonPolicy::default();
        policy.agent.allowed_artifact_roots.clear();
        let mut artifact_root_seen = false;
        for (line_number, line) in text.lines().enumerate() {
            let line = line.split('#').next().unwrap_or("").trim();
            if line.is_empty() || line.starts_with('[') {
                continue;
            }
            let (key, value) = line.split_once('=').ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("daemon policy line {} is not key=value", line_number + 1),
                )
            })?;
            let key = key.trim();
            let value = value.trim().trim_matches('"');
            match key {
                "allow_adhoc_human_bootstrap" => {
                    policy.allow_adhoc_human_bootstrap = parse_bool(value, line_number)?;
                }
                "read_only" => policy.agent.read_only = parse_bool(value, line_number)?,
                "allow_power_control" => {
                    policy.agent.allow_power_control = parse_bool(value, line_number)?;
                }
                "max_voltage_mv" => {
                    policy.agent.max_voltage_mv = value.parse().map_err(|_| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            format!("max_voltage_mv on line {} is not u16", line_number + 1),
                        )
                    })?;
                }
                "allow_bootloader" => {
                    policy.agent.allow_bootloader = parse_bool(value, line_number)?;
                }
                "allow_erase_chip" => {
                    policy.agent.allow_erase_chip = parse_bool(value, line_number)?;
                }
                "allowed_artifact_root" => {
                    policy
                        .agent
                        .allowed_artifact_roots
                        .push(PathBuf::from(value));
                    artifact_root_seen = true;
                }
                "allow_any_path" => {
                    if parse_bool(value, line_number)? {
                        policy.agent.allowed_artifact_roots.clear();
                        policy.agent.allowed_artifact_roots.push(PathBuf::from("/"));
                    }
                    artifact_root_seen = true;
                }
                _ => {}
            }
        }
        if !artifact_root_seen {
            policy.agent.allowed_artifact_roots = vec![PathBuf::from(".")];
        }
        if policy.agent.max_voltage_mv > 5000 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "max_voltage_mv exceeds the 5000 mV hardware ceiling",
            ));
        }
        Ok(policy)
    }

    fn parse_bool(value: &str, line: usize) -> io::Result<bool> {
        match value {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("boolean on line {} is not true/false", line + 1),
            )),
        }
    }
}
