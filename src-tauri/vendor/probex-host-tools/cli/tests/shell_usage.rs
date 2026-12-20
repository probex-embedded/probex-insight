// SPDX-License-Identifier: BSD-3-Clause

//! Bad shell input must fail cleanly with usage exit code. Exercise both
//! stdin and file mode through the built `probex-cli` binary.

use std::io::Write;
use std::process::{Command, Stdio};

struct Scratch(std::path::PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn malformed_input_has_a_usage_exit_without_opening_usb() {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = Scratch(
        std::env::temp_dir().join(format!("probex-cli-shell-{}-{nonce}", std::process::id())),
    );
    std::fs::create_dir(&scratch.0).unwrap();
    let script = scratch.0.join("commands.txt");
    for line in [
        "reset --kind",
        "flash app.elf --base",
        "flash app.elf --board",
        "rtt read 0 --bytes",
        "halt --unknown",
        "resume extra",
        "reset --knd tap",
        "reset --kind tap --kind ndm",
    ] {
        let input = format!("{line}\nprobes\n");
        std::fs::write(&script, &input).unwrap();
        for mode in ["shell", "run"] {
            let mut command = Command::new(env!("CARGO_BIN_EXE_probex-cli"));
            command
                .arg(mode)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if mode == "run" {
                command.arg(&script).stdin(Stdio::null());
            } else {
                command.stdin(Stdio::piped());
            }
            let mut child = command.spawn().unwrap();
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(input.as_bytes()).unwrap();
            }
            let output = child.wait_with_output().unwrap();
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert_eq!(output.status.code(), Some(1), "{mode}: {line}: {stderr}");
            assert!(stderr.contains("line 1:"), "{mode}: {line}: {stderr}");
            assert!(!stderr.contains("panicked"), "{mode}: {line}: {stderr}");
            assert!(!stderr.contains("line 2:"), "{mode}: {line}: {stderr}");
            assert!(output.stdout.is_empty(), "{mode}: {line}");
        }
    }
}

#[test]
fn shell_help_continues_and_flash_refuses_invalid_elf_before_opening_usb() {
    let binary = env!("CARGO_BIN_EXE_probex-cli");
    let mut child = Command::new(binary)
        .args(["--non-interactive", "shell"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"help\nhelp rtt read\nregs --help\nquit\n")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let help = String::from_utf8(output.stdout).unwrap();
    assert!(help.contains("disconnect") && help.contains("--bytes") && help.contains("mstatus"));

    let scratch =
        Scratch(std::env::temp_dir().join(format!("probex-cli-elf-{}", std::process::id())));
    std::fs::create_dir(&scratch.0).unwrap();
    let elf = scratch.0.join("fake.elf");
    std::fs::write(&elf, b"\x7fELF").unwrap();
    let output = Command::new(binary)
        .args(["--device", "hpm5100evk", "flash"])
        .arg(&elf)
        .arg("--probe")
        .arg("test-probe-unavailable")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("invalid .elf image"));
}

fn run_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_probex-cli"))
        .args(args)
        .stdin(Stdio::null())
        .output()
        .unwrap()
}

#[test]
fn global_json_envelope_and_jsonl_result_are_machine_readable() {
    let text = run_cli(&["--non-interactive", "--format", "json", "devices"]);
    assert_eq!(text.status.code(), Some(0), "{text:?}");
    assert!(text.stderr.is_empty(), "{text:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&text.stdout).unwrap();
    assert_eq!(envelope["schema_version"], 1);
    assert_eq!(envelope["ok"], true);
    assert_eq!(envelope["command"], "devices");
    assert!(envelope["data"].is_object());

    let missing = std::env::temp_dir().join(format!(
        "probex-cli-core-info-{}-{}.sock",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let streamed = run_cli(&["--daemon", missing.to_str().unwrap(), "core-info", "--json"]);
    assert_eq!(streamed.status.code(), Some(2), "{streamed:?}");
    let error: serde_json::Value = serde_json::from_slice(&streamed.stdout).unwrap();
    assert_eq!(error["schema_version"], 1);
    assert_eq!(error["ok"], false);
    assert_eq!(error["command"], "core-info");
    assert_eq!(error["error"]["exit_code"], 2);

    let jsonl = run_cli(&["--non-interactive", "--format", "jsonl", "devices"]);
    assert_eq!(jsonl.status.code(), Some(0), "{jsonl:?}");
    let lines = String::from_utf8(jsonl.stdout).unwrap();
    let events: Vec<serde_json::Value> = lines
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(events.last().unwrap()["event"], "result");
    assert_eq!(events.last().unwrap()["schema_version"], 1);
}

#[test]
fn json_usage_and_transport_failures_keep_the_exit_contract() {
    let usage = run_cli(&["--json", "read", "not-hex", "1"]);
    assert_eq!(usage.status.code(), Some(1), "{usage:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&usage.stdout).unwrap();
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["error"]["code"], "usage");
    assert_eq!(envelope["error"]["exit_code"], 1);

    let endpoint = std::env::temp_dir().join(format!(
        "probex-cli-missing-{}-{}.sock",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let transport = run_cli(&["--json", "--daemon", endpoint.to_str().unwrap(), "probes"]);
    assert_eq!(transport.status.code(), Some(2), "{transport:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&transport.stdout).unwrap();
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["error"]["code"], "transport");
    assert_eq!(envelope["error"]["exit_code"], 2);
}

#[test]
fn json_alias_conflicts_with_explicit_format() {
    let output = run_cli(&["--json", "--format", "json", "devices"]);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["command"], "cli");
}

#[test]
fn json_help_and_version_are_wrapped_as_machine_readable_output() {
    let help = run_cli(&["--format", "json", "--help"]);
    assert_eq!(help.status.code(), Some(0), "{help:?}");
    assert!(help.stderr.is_empty(), "{help:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&help.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
    assert_eq!(envelope["command"], "help");
    assert!(envelope["data"]["output"]
        .as_str()
        .unwrap()
        .contains("Usage: probex-cli"));

    let version = run_cli(&["--json", "--version"]);
    assert_eq!(version.status.code(), Some(0), "{version:?}");
    assert!(version.stderr.is_empty(), "{version:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&version.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
    assert_eq!(envelope["command"], "version");
    assert!(envelope["data"]["output"]
        .as_str()
        .unwrap()
        .starts_with("probex-cli "));
}

#[test]
fn required_daemon_failure_does_not_fall_back_to_in_process() {
    let runtime = std::env::temp_dir().join(format!(
        "probex-cli-required-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(runtime.join("probex")).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_probex-cli"))
        .args(["--json", "--daemon", "required", "probes"])
        .env("XDG_RUNTIME_DIR", &runtime)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(runtime);
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["error"]["code"], "transport");
    assert_eq!(envelope["error"]["exit_code"], 2);
}

#[cfg(unix)]
#[test]
fn cli_dev_wrapper_scopes_desktop_developer_tools() {
    use std::os::unix::fs::PermissionsExt;

    let directory = std::env::temp_dir().join(format!(
        "probex-cli-dev-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let desktop = directory.join("probex-desktop");
    std::fs::write(
        &desktop,
        "#!/bin/sh\n[ \"$PROBEX_DEV_TOOL_BRIDGE\" = 1 ] || exit 9\nprintf '{\"catalog\":true}'\n",
    )
    .unwrap();
    std::fs::set_permissions(&desktop, std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_probex-cli"))
        .args(["--json", "dev", "--fpga-catalog"])
        .env("PROBEX_DESKTOP", &desktop)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(directory);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
    assert_eq!(envelope["command"], "dev");
    assert_eq!(envelope["data"]["catalog"], true);
}

#[cfg(unix)]
#[test]
fn cli_dev_fpga_commands_prefer_standalone_fpga_programmer_when_present() {
    use std::os::unix::fs::PermissionsExt;

    let directory = std::env::temp_dir().join(format!(
        "probex-cli-fpga-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let fpga = directory.join("probex-fpga-programmer");
    std::fs::write(
        &fpga,
        "#!/bin/sh\n[ \"$PROBEX_DEV_TOOL_BRIDGE\" = 1 ] || exit 9\nprintf '{\"standalone\":true}'\n",
    )
    .unwrap();
    std::fs::set_permissions(&fpga, std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_probex-cli"))
        .args(["--json", "dev", "--fpga-catalog"])
        .env("PROBEX_FPGA_PROGRAMMER", &fpga)
        .env("PROBEX_DESKTOP", "/nonexistent/probex-desktop")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(directory);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let envelope: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(envelope["ok"], true);
    assert_eq!(envelope["command"], "dev");
    assert_eq!(envelope["data"]["standalone"], true);
}
