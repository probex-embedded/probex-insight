// SPDX-License-Identifier: BSD-3-Clause

//! `shell` and `run`: one session, several commands.
//!
//! **This exists because the daemon scopes a session to its connection**
//! (`CLI-DESIGN.md` §2). A breakpoint set by a one-shot command is released
//! when that command's process exits, so anything that has to survive between
//! commands needs one process holding one session - and that is all this is.
//!
//! It is not a service: no socket, nothing connects to it, and it ends when the
//! input ends. It is also not a second implementation of the commands - it
//! parses a line into the same [`Invocation`] the one-shot mode builds from
//! `clap`, and hands it to the same dispatch.

use std::io::{self, BufRead, BufReader, Write};

use crate::dispatch::{self, Invocation};
use crate::exit::Failure;
use crate::session::Session;
use crate::{connect, Cli};

/// Read commands from a file, or from stdin when `script` is `None`.
///
/// **A script stops at the first failure and an interactive session does not.**
/// That is the same choice a shell makes with `set -e`, and it is the one that
/// matches the readers: a person at a prompt wants to see the error and try the
/// next thing, and a script wants to stop before the commands after a failure
/// run against a state the failure left behind.
pub fn run(
    cli: &Cli,
    script: Option<&std::path::Path>,
    mut connect_now: bool,
) -> Result<(), Failure> {
    let interactive = script.is_none() && cli.interactive();
    let mut reader: Box<dyn BufRead> = match script {
        Some(path) => Box::new(BufReader::new(
            std::fs::File::open(path)
                .map_err(|error| Failure::usage(format!("{}: {error}", path.display())))?,
        )),
        None => Box::new(io::stdin().lock()),
    };

    let mut target = connect::target(cli)?;
    let mut configured = !interactive;
    let mut held: Option<Session> = None;
    let mut failures = 0usize;
    let mut number = 0usize;

    if interactive && !connect_now {
        eprintln!("Use 'connect' to select a target, 'devices' to list boards, or 'probe-info' to inspect the probe.");
    }

    loop {
        let invocation = if std::mem::take(&mut connect_now) {
            Ok(Invocation::Connect)
        } else {
            if interactive {
                match (held.is_some(), target.device.as_deref()) {
                    (true, device) => eprint!(
                        "probex[{} @ {}]> ",
                        device.unwrap_or("generic"),
                        target.probe
                    ),
                    (false, Some(device)) => eprint!("probex[{device} offline]> "),
                    (false, None) => eprint!("probex> "),
                }
                io::stderr()
                    .flush()
                    .map_err(|error| Failure::usage(format!("writing prompt: {error}")))?;
            }
            let mut line = String::new();
            if reader
                .read_line(&mut line)
                .map_err(|error| Failure::usage(format!("reading input: {error}")))?
                == 0
            {
                break;
            }
            number += 1;
            match strip_comment(&line).trim() {
                "" => continue,
                "quit" | "exit" => break,
                "disconnect" => {
                    held = None;
                    continue;
                }
                command => parse(command),
            }
        };

        let result = invocation.and_then(|invocation| {
            if interactive
                && held.is_none()
                && invocation.uses_target()
                && (!configured || invocation == Invocation::Connect)
            {
                configured = false;
                configured =
                    connect::configure(cli, &mut target, &mut reader, &mut io::stderr(), true)?;
                if !configured {
                    return Ok(());
                }
            }
            dispatch::run(&target, &mut held, false, invocation)
        });
        if let Err(failure) = result {
            if number == 0 {
                eprintln!("{failure}");
                eprintln!("Use 'connect' to retry or 'probes' to check the USB adapters.");
            } else {
                eprintln!("line {number}: {failure}");
            }
            failures += 1;
            if !interactive {
                return Err(Failure {
                    exit: failure.exit,
                    message: format!("stopped at line {number}: {failure}"),
                });
            }
        }
    }

    if failures > 0 && interactive {
        eprintln!("{failures} command(s) failed");
    }
    Ok(())
}

/// Accept UTF-8 files from Windows editors. A quoted path can contain '#'.
pub(crate) fn strip_comment(line: &str) -> &str {
    let line = line.strip_prefix('\u{feff}').unwrap_or(line);
    let mut quoted = false;
    for (i, c) in line.char_indices() {
        match c {
            '"' => quoted = !quoted,
            '#' if !quoted => return &line[..i],
            _ => {}
        }
    }
    line
}

/// Group double-quoted fields without shell expansion or backslash escapes.
fn arguments(line: &str) -> Result<Vec<String>, Failure> {
    let mut args = vec!["probex-cli".to_owned()];
    let mut field = None;
    let mut quoted = false;
    for c in line.chars() {
        if c.is_whitespace() && !quoted {
            if let Some(value) = field.take() {
                args.push(value);
            }
        } else {
            let value = field.get_or_insert_with(String::new);
            if c == '"' {
                quoted = !quoted;
            } else {
                value.push(c);
            }
        }
    }
    if quoted {
        return Err(Failure::usage("unterminated double quote"));
    }
    if let Some(value) = field {
        args.push(value);
    }
    Ok(args)
}

/// Parse the same command grammar as one-shot mode, without the global target
/// options: a shell holds one target and must not silently retarget a session.
pub fn parse(line: &str) -> Result<Invocation, Failure> {
    match parse_command(line)? {
        Ok(command) => crate::to_invocation(&command),
        Err(help) => Ok(Invocation::Help(help)),
    }
}

pub(crate) fn parse_command(line: &str) -> Result<Result<crate::Command, String>, Failure> {
    use clap::Parser;

    #[derive(Parser)]
    #[command(
        about = "ProbeX command shell",
        after_help = "Shell commands: disconnect (release the session), quit or exit (leave the shell). Use 'help <command>' for command options."
    )]
    struct ShellLine {
        #[command(subcommand)]
        command: crate::Command,
    }

    match ShellLine::try_parse_from(arguments(line)?) {
        Ok(parsed) => Ok(Ok(parsed.command)),
        Err(error) if !error.use_stderr() => Ok(Err(error.to_string())),
        Err(error) => Err(Failure::usage(error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::Rtt;
    use probex_proto::ResetKind;

    #[test]
    fn windows_script_preserves_paths_comments_and_unicode() {
        let line = strip_comment("\u{feff}read \"C:\\构建 1\\#a.bin\" 4 # comment\r\n");
        assert_eq!(
            arguments(line).unwrap(),
            ["probex-cli", "read", r"C:\构建 1\#a.bin", "4"]
        );
        assert!(arguments("read \"x").is_err());
        assert_eq!(
            arguments(r#"foo --out="a b" """#).unwrap(),
            ["probex-cli", "foo", "--out=a b", ""]
        );
    }

    /// **Every command in `CLI-DESIGN.md` §3 parses to the invocation the
    /// one-shot mode builds.** The shell is not a second implementation; this
    /// is what says so.
    #[test]
    fn every_command_in_the_closed_set_parses() {
        let cases: Vec<(&str, Invocation)> = vec![
            ("probes", Invocation::Probes),
            (
                "gpio capabilities",
                Invocation::Gpio(crate::gpio::Gpio::Capabilities),
            ),
            ("status", Invocation::Status),
            (
                "primitive-read dmstatus gpr16 --repeat 2",
                Invocation::PrimitiveRead(
                    [
                        probex_core::PrimitiveRead::Dmstatus,
                        probex_core::PrimitiveRead::Gpr16,
                    ]
                    .repeat(2),
                ),
            ),
            (
                "read 0x200000 16",
                Invocation::Read {
                    addr: 0x20_0000,
                    len: 16,
                },
            ),
            (
                "ram-speed 200000 4096 --method progbuf",
                Invocation::RamSpeed {
                    addr: 0x20_0000,
                    len: 4096,
                    method: crate::commands::RamMethod::Progbuf,
                    runs: 1,
                },
            ),
            (
                "write 200000 deadbeef",
                Invocation::Write {
                    addr: 0x20_0000,
                    bytes: vec![0xde, 0xad, 0xbe, 0xef],
                },
            ),
            (
                "regs a0 a1 pc",
                Invocation::Regs {
                    names: vec!["a0".into(), "a1".into(), "pc".into()],
                },
            ),
            ("halt", Invocation::Halt(Default::default())),
            ("resume", Invocation::Resume { if_stop: None }),
            (
                "stop-snapshot",
                Invocation::StopSnapshot(Default::default()),
            ),
            (
                "resume --if-stop 123",
                Invocation::Resume { if_stop: Some(123) },
            ),
            (
                "step",
                Invocation::Step {
                    opts: Default::default(),
                    n: 1,
                },
            ),
            (
                "step 4",
                Invocation::Step {
                    opts: Default::default(),
                    n: 4,
                },
            ),
            (
                "reset --kind tap --halt",
                Invocation::Reset {
                    kind: ResetKind::Tap,
                    halt: true,
                },
            ),
            (
                "break 0x20000c --hw",
                Invocation::Break {
                    addr: 0x0020_000c,
                    hardware: true,
                },
            ),
            (
                "unbreak 0x20000c",
                Invocation::Unbreak { addr: 0x0020_000c },
            ),
            ("breaks", Invocation::Breaks),
            (
                "flash app.elf --base 0x80000000 --no-verify",
                Invocation::Flash {
                    image: std::path::PathBuf::from("app.elf"),
                    base: 0x8000_0000,
                    verify: false,
                    board: String::new(),
                },
            ),
            ("rtt status 0", Invocation::Rtt(Rtt::Status { channel: 0 })),
        ];

        for (line, expected) in cases {
            assert_eq!(parse(line).unwrap(), expected, "parsing `{line}`");
        }
    }

    #[test]
    fn incomplete_options_are_usage_errors_instead_of_panics() {
        for line in [
            "reset --kind",
            "reset --kind --halt",
            "flash app.elf --base",
            "flash app.elf --board",
            "flash app.elf --board --no-verify",
            "rtt read 0 --bytes",
        ] {
            let failure = parse(line).unwrap_err();
            assert_eq!(failure.exit, crate::exit::Exit::Usage, "{line}");
        }
    }

    #[test]
    fn malformed_commands_cannot_silently_dispatch_a_target_operation() {
        for line in [
            "halt --unknown",
            "resume extra",
            "reset --knd tap",
            "reset --kind tap --kind ndm",
            "step 1 2",
            "read 0x20000 4 extra",
            "write 0x20000 deadbeef extra",
            "break 0x20000 --hardware",
            "unbreak 0x20000 extra",
            "breaks extra",
            "watch set 0xffffffff --length 2",
            "watch set 0 --length 0",
            "watch set 0 --access-size 3",
            "watch set 0 --value-mask f0",
            "watch set 0 --access execute",
            "regs-write a0=0x100000000",
            "regs-write pc",
            "regs-write =abcd",
            "regs --unknown",
            "flash app.elf --base 0 --base 4",
            "rtt read 0 --bytes 64 --bytes 32",
            "status --probe another",
            "probes extra",
            "shell",
            "run commands.txt",
        ] {
            let failure = parse(line).unwrap_err();
            assert_eq!(failure.exit, crate::exit::Exit::Usage, "{line}");
        }
    }

    #[test]
    fn named_values_do_not_become_positional_arguments() {
        assert_eq!(
            parse("flash --board hpm5100evk --base 0x80000000 app.elf --no-verify").unwrap(),
            Invocation::Flash {
                image: "app.elf".into(),
                base: 0x8000_0000,
                verify: false,
                board: "hpm5100evk".into(),
            }
        );
        assert_eq!(
            parse("rtt read --bytes 32 0").unwrap(),
            Invocation::Rtt(Rtt::Read {
                channel: 0,
                bytes: 32
            })
        );
    }

    #[test]
    fn shell_help_uses_the_command_grammar() {
        let failure = parse("erase 0x80000000").unwrap_err();
        assert_eq!(failure.exit, crate::exit::Exit::Usage);
        assert!(failure.message.contains("erase"), "{}", failure.message);
        let Invocation::Help(help) = parse("help").unwrap() else {
            panic!("expected shell help");
        };
        for name in ["probes", "read", "flash", "rtt"] {
            assert!(help.contains(name), "{name} missing from shell help");
        }
        assert!(matches!(parse("regs --help"), Ok(Invocation::Help(_))));
    }

    /// `soc-write` is one of §3.5's five mechanisms and is still refused here,
    /// because its register values live in a board profile and the profile
    /// directory is the gdbserver's. The refusal has to say where to go.
    #[test]
    fn soc_write_is_refused_with_the_place_that_can_do_it() {
        let failure = parse("reset --kind soc-write").unwrap_err();
        assert!(
            failure.message.contains("probex-gdbserver"),
            "{}",
            failure.message
        );
    }

    /// A comment is a comment anywhere, and a blank line is nothing.
    #[test]
    fn comments_and_blank_lines_are_not_commands() {
        assert_eq!(
            strip_comment("read 0 4 # the reset vector").trim(),
            "read 0 4"
        );
        assert_eq!(strip_comment("   # all of it").trim(), "");
    }
}
