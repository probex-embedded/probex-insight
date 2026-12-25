// SPDX-License-Identifier: BSD-3-Clause
use super::*;

#[derive(Default)]
struct Hart {
    memory: &'static str,
    writes: Mutex<Vec<Vec<u8>>>,
    points: Mutex<Vec<Vec<Point>>>,
    triggers: Mutex<Vec<(bool, Vec<u8>)>>,
    steps: Mutex<u32>,
    switched: AtomicBool,
}

impl Target for Hart {
    fn resume_on_detach(&self) -> bool {
        hpm_vflash::single_core(self.memory)
    }
    async fn current(&self) -> bool {
        true
    }
    async fn threads(&self) -> Option<Arc<Threads>> {
        let tasks = if self.switched.load(Ordering::Relaxed) {
            r#"[{"id":48,"name":"WriterA","state":"Blocked","pc":65796,"sp":561152},{"id":32,"name":"WriterB","state":"Running"}]"#
        } else {
            r#"[{"id":48,"name":"WriterA","state":"Running"},{"id":32,"name":"WriterB","state":"Blocked","pc":66048,"sp":557056}]"#
        };
        Some(Arc::new(Threads {
            tasks: serde_json::from_str(tasks).unwrap(),
            ..Default::default()
        }))
    }
    async fn writable(&self, _: u32, _: usize) -> bool {
        false
    }
    async fn trigger(&self, install: bool, args: &[u8]) -> Result<Vec<u8>, String> {
        self.triggers.lock().unwrap().push((install, args.to_vec()));
        Ok(vec![args[0], 0xaa])
    }
    async fn publish(&self, mut points: Vec<Point>) {
        points.sort();
        self.points.lock().unwrap().push(points);
    }
    async fn transact_v2_frame(
        &self,
        tunnel: u8,
        op: u8,
        aux: u8,
        body: &[u8],
        _: u64,
    ) -> Result<Vec<u8>, String> {
        assert_eq!((tunnel, aux), (1, 0));
        match op {
            7..=10 => {
                // Some GDB builds implement stepi by continuing to a temporary
                // software breakpoint after the four-byte NOP.
                let software_step = op == 9
                    && self
                        .points
                        .lock()
                        .unwrap()
                        .last()
                        .is_some_and(|points| points.contains(&(0, 0x10104, 4)));
                if op == 10 {
                    assert_eq!(body, [1]);
                }
                if op == 10 || software_step {
                    *self.steps.lock().unwrap() += 1;
                }
                let mut reply = vec![0; 12];
                if op == 9 && !software_step {
                    self.switched.store(true, Ordering::Relaxed);
                } else {
                    reply[8] = 1;
                }
                Ok(reply)
            }
            rv32::REG_BATCH => {
                assert_eq!(body, rv32::batch(33));
                let mut data = vec![33, 0];
                let mut regs = [0u32; 33];
                if self.switched.load(Ordering::Relaxed) {
                    regs[2] = 0x88000;
                    regs[32] = 0x10200;
                } else {
                    regs[2] = 0x89000;
                    regs[32] = 0x10100 + *self.steps.lock().unwrap() * 4;
                }
                for word in regs {
                    data.extend([0, 4]);
                    data.extend(word.to_le_bytes());
                }
                Ok(data)
            }
            rv32::WRITE_CPU => {
                self.writes.lock().unwrap().push(body.to_vec());
                Ok(Vec::new())
            }
            rv32::READ_CPU => {
                let len =
                    usize::from(body[0]) * usize::from(u16::from_le_bytes([body[1], body[2]]));
                Ok([0x13, 0, 0, 0].into_iter().cycle().take(len).collect())
            }
            _ => panic!("unexpected operation {op}"),
        }
    }
}

#[tokio::test]
async fn rv32_only_clean_single_core_detach_resumes() {
    for (memory, pending, resumed) in [
        ("hpm5151xpex", false, true),
        ("hpm5151xpex", true, false),
        ("hpm6280xepx", false, false),
    ] {
        let hart = Hart {
            memory,
            ..Default::default()
        };
        let mut ctx = GdbSessionContext::default();
        if pending {
            ctx.flash.reject();
        }
        assert!(ctx.clean_points(&hart).await);
        assert!(!hart.switched.load(Ordering::Relaxed));
        assert_eq!(handle_gdb_command("D", b"D", &hart, &mut ctx).await, "OK");
        assert_eq!(hart.switched.load(Ordering::Relaxed), resumed);
    }
}

#[tokio::test]
async fn rv32_large_binary_download_respects_probe_transfer_limit() {
    let hart = Hart::default();
    let data: Vec<u8> = (0..4080).map(|n| (n % 251) as u8).collect();
    hart.write_memory(0x4f0, &data).await.unwrap();
    let writes = hart.writes.lock().unwrap();
    assert_eq!(writes.len(), 4);
    for (i, chunk) in data.chunks(1024).enumerate() {
        let expected = rv32::memory(0x4f0 + (i * 1024) as u32, chunk.len(), Some(chunk));
        assert_eq!(Some(&writes[i]), expected.as_ref());
    }
}

fn server() -> GdbServerState {
    let s = GdbServerState::default();
    s.running.store(true, Ordering::Relaxed);
    s
}

#[tokio::test]
#[ignore = "requires GNU GDB with RISC-V support and loopback TCP"]
async fn live_gnu_gdb() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let gdb = tokio::task::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(
            std::env::var("RISCV_GDB").unwrap_or_else(|_| "gdb-multiarch".into()),
        );
        cmd.env("LC_ALL", "C")
            .args(["-nx", "-batch", "-iex", "set auto-load off"]);
        if let Ok(file) = std::env::var("RSP_LOG") {
            cmd.args(["-ex", &format!("set remotelogfile {file}")]);
        }
        for line in [
            "set architecture riscv:rv32",
            "set remotetimeout 3",
            &format!("target remote {addr}"),
            "maintenance packet qC",
            "info threads",
            r#"thread apply all printf "REG %x %x\n", $pc, $sp"#,
            "thread 1",
            "maintenance packet Z1,10100,4",
            "maintenance packet Z2,88000,4",
            "maintenance packet z1,10100,4",
            "maintenance packet z2,88000,4",
            "stepi",
            r#"printf "STEP %x\n", $pc"#,
            "continue",
            "maintenance packet qC",
            r#"printf "SWITCH %x %x\n", $pc, $sp"#,
            "detach",
        ] {
            cmd.args(["-ex", line]);
        }
        cmd.output().unwrap()
    });
    let target = Hart::default();
    let state = server();
    let serve = async {
        let (stream, _) = listener.accept().await.unwrap();
        stream.set_nodelay(true).unwrap();
        assert!(serve_session(stream, &target, &state).await);
    };
    let ((), out) =
        tokio::time::timeout(Duration::from_secs(15), async { tokio::join!(serve, gdb) })
            .await
            .unwrap();
    let out = out.unwrap();
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    println!("{log}");
    assert!(out.status.success());
    assert!(!log.contains("without sending a thread-id"));
    check_session(&target);
    for text in [
        "WriterA",
        "WriterB",
        "REG 10100 89000",
        "REG 10200 88000",
        "STEP 10104",
        "QC30",
        "QC20",
        "SWITCH 10200 88000",
    ] {
        assert!(log.contains(text), "{text}");
    }
}

fn check_session(target: &Hart) {
    assert_eq!(*target.steps.lock().unwrap(), 1);
    assert!(target.switched.load(Ordering::Relaxed));
    let bp = (1, 0x10100, 4);
    let wp = (2, 0x88000, 4);
    let points = target.points.lock().unwrap();
    let mut expected = vec![vec![bp], vec![bp, wp], vec![wp], vec![]];
    let triggers = target.triggers.lock().unwrap();
    if points.len() > 4 {
        expected.extend([vec![(0, 0x10104, 4)], vec![]]);
        assert_eq!(
            &triggers[4..],
            &[
                (true, rv_point_args(0, 0x10104, 4).unwrap().to_vec()),
                (false, vec![4, 0xaa])
            ]
        );
    }
    assert_eq!(*points, expected);
    assert_eq!(triggers.len(), expected.len());
    assert_eq!(triggers[2], (false, vec![4, 0xaa]));
    assert_eq!(triggers[3], (false, vec![2, 0xaa]));
}

// Use a small pipe to force fragmented reads of qSupported and target.xml.
// The transcript already contains the wire checksums and ACK boundaries.
async fn replay(log: &str) -> Hart {
    let target = Hart::default();
    let state = server();
    let (mut client, stream) = tokio::io::duplex(64);
    let drive = async {
        for (index, line) in log.lines().enumerate() {
            let (direction, bytes) = line.split_once(' ').unwrap();
            match direction {
                "w" => client.write_all(bytes.as_bytes()).await.unwrap(),
                "r" => {
                    let mut reply = vec![0; bytes.len()];
                    client.read_exact(&mut reply).await.unwrap();
                    assert_eq!(String::from_utf8_lossy(&reply), bytes, "line {}", index + 1);
                }
                _ => panic!("unknown direction {direction}"),
            }
        }
        client.shutdown().await.unwrap();
        assert_eq!(client.read(&mut [0]).await.unwrap(), 0, "extra reply");
    };
    let session = serve_session(stream, &target, &state);
    let (clean, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(session, drive)
    })
    .await
    .unwrap();
    assert!(clean);
    target
}

#[tokio::test]
async fn recorded_gnu_gdb() {
    let hart = replay(include_str!("../../tests/fixtures/gdb/gnu.rsp")).await;
    check_session(&hart);
}

#[tokio::test]
async fn resume_reports_new_task_and_rejects_stepping_a_saved_thread() {
    let hart = replay(
        "w $qfThreadInfo#bb
r +$m30,20#5e
w +$vCont;s:20;c#f2
r +$E01#a6
w +$vCont;c#a8
r +$T05thread:20;#08
w +$qC#b4
r +$QC20#f6
w +$D#44
r +$OK#9a",
    )
    .await;
    assert_eq!(*hart.steps.lock().unwrap(), 0);
}

#[tokio::test]
async fn retransmit_does_not_repeat_step_and_eof_releases_owned_trigger() {
    let hart = replay(
        "w $s#00
r -
w $s#73
r +$S05#b8
w -
r $S05#b8
w $s#73
r +$S05#b8
w +$Z1,10100,4#09
r +$OK#9a",
    )
    .await;
    assert_eq!(*hart.steps.lock().unwrap(), 1);
    let actions = hart.triggers.lock().unwrap();
    assert_eq!(actions.len(), 2);
    assert_eq!(actions[1], (false, vec![4, 0xaa]));
}

struct ArmReplayTarget {
    jtag_flags: Option<u16>,
    native: Option<Result<probex_core::ArmCoreStatus, String>>,
    fail_final_read: AtomicBool,
    wire: Option<Mutex<Box<dyn crate::cortex_bridge::ArmExchange>>>,
    cortex: Option<cortex_points::Options>,
    events: Mutex<Vec<&'static str>>,
    fail_go: AtomicBool,
    regs: Mutex<[u32; 37]>,
    running: AtomicBool,
    memory: Mutex<std::collections::HashMap<u32, u8>>,
    faults: Mutex<std::collections::VecDeque<(u32, u32, bool)>>,
    recovery: Mutex<Option<ArmRecovery>>,
}

impl Default for ArmReplayTarget {
    fn default() -> Self {
        let mut regs = [0u32; 37];
        regs[13] = 0x2000_1000;
        regs[14] = 0xffff_ffff;
        regs[15] = 0x0800_0100;
        regs[16] = 0x0100_0000;
        Self {
            native: None,
            events: Default::default(),
            fail_go: AtomicBool::new(false),
            regs: Mutex::new(regs),
            jtag_flags: None,
            cortex: None,
            wire: None,
            fail_final_read: AtomicBool::new(false),
            running: AtomicBool::new(false),
            memory: Mutex::new((0xe000_ed00..).zip(0x410f_c241u32.to_le_bytes()).collect()),
            faults: Default::default(),
            recovery: Default::default(),
        }
    }
}

#[tokio::test]
async fn native_continue_preserves_hooks_and_never_replays_unknown_resume() {
    let stopped = probex_core::ArmCoreStatus {
        dhcsr: 0x30003,
        dfsr: 2,
        halted: true,
        sleeping: false,
        lockup: false,
        debug_enabled: true,
        reset_sticky: false,
        retire_sticky: false,
    };
    let mut target = ArmReplayTarget {
        native: Some(Ok(stopped)),
        ..Default::default()
    };
    assert!(target.control(2).await.unwrap());
    assert_eq!(*target.events.lock().unwrap(), ["go", "native", "halt"]);
    target.events.lock().unwrap().clear();
    target.native = Some(Err("lost resume receipt".into()));
    assert_eq!(target.control(2).await.unwrap_err(), "lost resume receipt");
    assert_eq!(*target.events.lock().unwrap(), ["go", "native"]);
    assert!(!target.running.load(Ordering::SeqCst));
}

impl Target for ArmReplayTarget {
    async fn swd_check(&self, _check: probex_core::SwdCheck) -> Result<String, String> {
        Ok("checked".into())
    }

    async fn native_control(
        &self,
        step: bool,
    ) -> Result<Option<probex_core::ArmCoreStatus>, String> {
        if step {
            return Ok(None);
        }
        if self.native.is_some() {
            self.events.lock().unwrap().push("native");
        }
        self.native.clone().transpose()
    }

    async fn read_memory(&self, addr: u32, len: usize) -> Result<Vec<u8>, String> {
        if len > 4
            && self
                .fail_final_read
                .load(std::sync::atomic::Ordering::Relaxed)
            && self
                .cortex
                .as_ref()
                .is_some_and(|o| o.path.with_extension("pending").exists())
        {
            return Err("Injected lost final read".into());
        }
        arm_read_memory(self, addr, len).await
    }
    fn cortex_options(&self) -> Option<&cortex_points::Options> {
        self.cortex.as_ref()
    }
    async fn arm_event(&self, event: ScriptCommand) -> Result<(), String> {
        self.events.lock().unwrap().push(match event {
            ScriptCommand::BeforeGo => {
                if self.fail_go.load(Ordering::SeqCst) {
                    return Err("BeforeGo failed".into());
                }
                "go"
            }
            ScriptCommand::AfterHalt => "halt",
            ScriptCommand::ResetHalt => "reset",
            _ => panic!("GDB must not reattach or disconnect the workbench"),
        });
        Ok(())
    }
    async fn current(&self) -> bool {
        true
    }
    async fn threads(&self) -> Option<Arc<Threads>> {
        Some(Arc::new(Threads {
            tasks: serde_json::from_str(
                r#"[{"id":48,"name":"Worker","state":"Blocked","pc":512,"sp":4096,"ra":511},{"id":32,"name":"Main","state":"Running"}]"#,
            )
            .unwrap(),
            ..Default::default()
        }))
    }
    async fn writable(&self, _: u32, _: usize) -> bool {
        true
    }
    async fn trigger(&self, _: bool, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("Not an RV32 target".into())
    }
    async fn publish(&self, _: Vec<Point>) {}
    async fn retain_arm_recovery(&self, recovery: ArmRecovery) {
        *self.recovery.lock().unwrap() = Some(recovery);
    }
    fn arm_config(&self) -> Option<ArmGdb> {
        Some(ArmGdb {
            jtag_flags: self.jtag_flags,
            swd_flags: 0,
            psoc6: false,
            epoch: 1,
            dwt_v2: false,
            ap: if self.wire.is_some() { 0 } else { 3 },
            clock_hz: if self.jtag_flags.is_some() {
                10_000_000
            } else {
                1_000_000
            },
        })
    }
    async fn transact_v2_frame(
        &self,
        tunnel: u8,
        op: u8,
        aux: u8,
        body: &[u8],
        _: u64,
    ) -> Result<Vec<u8>, String> {
        assert_eq!((tunnel, aux), (3, 0));
        if let Some(wire) = &self.wire {
            let result = wire.lock().unwrap().exchange(tunnel, op, body, 1500)?;
            assert_eq!(result.status, 0);
            return Ok(result.body);
        }
        match op {
            0x0b => {
                assert_eq!(
                    &body[4..],
                    &[3, 0, 2, 0, 6, 8, 3, 3, 0xfc, 0, 0, 0, 0, 0, 6, 8, 3, 3, 0, 0, 0, 0, 0, 0]
                );
                let mut data = vec![2, 0, 255, 255, 0, 0, 0, 0];
                for value in [0x24770011u64, 0x40000042] {
                    data.extend([1, 0, 0, 0]);
                    data.extend(value.to_le_bytes());
                }
                Ok(data)
            }
            0x09 => {
                assert_eq!(body[4], 3);
                let count = body[5] as usize;
                if let Some(flags) = self.jtag_flags {
                    assert_eq!(count, if flags == 0xc000 { 17 } else { 1 });
                } else {
                    assert!((1..=16).contains(&count));
                }
                let mut reply = vec![count as u8];
                for index in 0..count {
                    let at = 6 + index * 6;
                    let write = body[at] != 0;
                    let selector = body[at + 1];
                    let value = u32::from_le_bytes(body[at + 2..at + 6].try_into().unwrap());
                    if (selector >= 32 && !matches!(selector, 0x21 | 0x24))
                        || (selector >= 17 && write)
                    {
                        return Err("Invalid ARM register".into());
                    }
                    let mut regs = self.regs.lock().unwrap();
                    if write {
                        regs[selector as usize] = value;
                    }
                    let read = regs[selector as usize];
                    reply.push(0);
                    reply.extend_from_slice(&read.to_le_bytes());
                }
                Ok(reply)
            }
            0x03 => {
                assert_eq!(body[10], 3);
                let address = u32::from_le_bytes(body[4..8].try_into().unwrap());
                let words = u16::from_le_bytes(body[8..10].try_into().unwrap()) as usize;
                let mut reply = vec![0u8; words * 4];
                if (0xe000_edf0..0xe000_edf4).contains(&address) && words == 1 {
                    if !self.running.load(Ordering::Relaxed) {
                        reply[..4]
                            .copy_from_slice(&((1u32 << 17) | (1u32 << 16) | 1).to_le_bytes());
                    }
                } else {
                    let memory = self.memory.lock().unwrap();
                    for (index, byte) in reply.iter_mut().enumerate() {
                        *byte = memory
                            .get(&(address.wrapping_add(index as u32)))
                            .copied()
                            .unwrap_or(0);
                    }
                }
                Ok(reply)
            }
            0x04 => {
                assert_eq!(body[10], 3);
                let address = u32::from_le_bytes(body[4..8].try_into().unwrap());
                let words = u16::from_le_bytes(body[8..10].try_into().unwrap()) as usize;
                let failure = {
                    let mut faults = self.faults.lock().unwrap();
                    let value = u32::from_le_bytes(body[12..16].try_into().unwrap());
                    if faults
                        .front()
                        .is_some_and(|&(a, v, _)| a == address && v == value)
                    {
                        faults.pop_front().map(|(_, _, applied)| applied)
                    } else {
                        None
                    }
                };
                if failure == Some(false) {
                    return Err("Mock write rejected".into());
                }
                if address == 0xe000_edf0 {
                    self.running.store(body[12] == 1, Ordering::Relaxed);
                    // GNU GDB can implement stepi by placing a temporary FPB v2
                    // breakpoint on the next Thumb instruction and continuing.
                    if body[12] == 1 {
                        let mut regs = self.regs.lock().unwrap();
                        let mut memory = self.memory.lock().unwrap();
                        let word = |addr: u32| {
                            u32::from_le_bytes(std::array::from_fn(|i| {
                                memory.get(&(addr + i as u32)).copied().unwrap_or_default()
                            }))
                        };
                        let next = regs[15].wrapping_add(2);
                        if (word(0xe000_2000) & 0xf000_0001 == 0x1000_0001
                            && word(0xe000_2008) == (next | 1))
                            || (self.cortex.is_some() && word(next) as u16 == 0xbe00)
                        {
                            regs[15] = next;
                            memory.insert(0xe000_ed30, 2);
                            self.running.store(false, Ordering::Relaxed);
                        }
                    }
                    if body[12] & 4 != 0 {
                        self.regs.lock().unwrap()[15] += 2;
                        self.memory.lock().unwrap().insert(0xe000_ed30, 1);
                    }
                } else if address == 0x4001e508 && self.cortex.is_some() {
                    let base = u32::from_le_bytes(body[12..16].try_into().unwrap());
                    let mut memory = self.memory.lock().unwrap();
                    assert_eq!(memory[&0x4001e504], 2);
                    for a in base..base + 4096 {
                        memory.insert(a, 255);
                    }
                } else if address == 0xe000_ed30 {
                    let mut m = self.memory.lock().unwrap();
                    *m.entry(address).or_default() &= !body[12];
                } else {
                    let mut memory = self.memory.lock().unwrap();
                    for index in 0..words * 4 {
                        memory.insert(address.wrapping_add(index as u32), body[12 + index]);
                    }
                }
                if failure == Some(true) {
                    return Err("Mock write receipt lost".into());
                }
                Ok(vec![])
            }
            _ => Err(format!("Unexpected ARM replay opcode 0x{op:02x}")),
        }
    }
}

fn rsp_frame(command: &str) -> String {
    let checksum = command
        .bytes()
        .fold(0u8, |sum, byte| sum.wrapping_add(byte));
    format!("${command}#{checksum:02x}")
}

async fn send_rsp_command(stream: &mut tokio::io::DuplexStream, command: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(rsp_frame(command).as_bytes())
        .await
        .unwrap();
    let mut ack = [0u8; 1];
    stream.read_exact(&mut ack).await.unwrap();
    assert_eq!(&ack, b"+");
    let mut byte = [0u8; 1];
    loop {
        stream.read_exact(&mut byte).await.unwrap();
        if byte[0] == b'$' {
            break;
        }
    }
    let mut body = Vec::new();
    loop {
        stream.read_exact(&mut byte).await.unwrap();
        if byte[0] == b'#' {
            break;
        }
        body.push(byte[0]);
    }
    let mut checksum = [0u8; 2];
    stream.read_exact(&mut checksum).await.unwrap();
    let expected = body.iter().fold(0u8, |sum, value| sum.wrapping_add(*value));
    assert_eq!(
        String::from_utf8_lossy(&checksum).to_ascii_lowercase(),
        format!("{expected:02x}")
    );
    String::from_utf8(body).unwrap()
}

#[tokio::test]
async fn fast_jtag_batches_gdb_snapshot_only_with_wait_recovery() {
    for flags in [0x4000, 0xc000] {
        let target = ArmReplayTarget {
            jtag_flags: Some(flags),
            ..Default::default()
        };
        let bytes = arm_registers(&target).await.unwrap();
        assert_eq!(bytes.len(), 17 * 4);
        assert_eq!(&bytes[60..64], &0x0800_0100u32.to_le_bytes());
    }
}

#[tokio::test]
async fn arm_gdb_exposes_threads_registers_points_and_saved_contexts() {
    let target = ArmReplayTarget::default();
    target.memory.lock().unwrap().insert(0xe000_2000, 0x21);
    target.memory.lock().unwrap().insert(0xe000_2008, 1);
    let state = server();
    let (mut client, stream) = tokio::io::duplex(4096);
    let session = serve_session(stream, &target, &state);
    let drive = async {
        assert_eq!(
            send_rsp_command(&mut client, "qfThreadInfo").await,
            "m20,30"
        );
        assert_eq!(send_rsp_command(&mut client, "qC").await, "QC20");
        assert_eq!(send_rsp_command(&mut client, "T30").await, "OK");
        assert_eq!(send_rsp_command(&mut client, "Hg30").await, "OK");
        let saved = send_rsp_command(&mut client, "g").await;
        assert_eq!(saved.len(), 17 * 8);
        assert_eq!(&saved[15 * 8..16 * 8], "00020000");
        assert_eq!(&saved[13 * 8..14 * 8], "00100000");
        assert_eq!(send_rsp_command(&mut client, "P0=01000000").await, "E01");
        assert_eq!(send_rsp_command(&mut client, "Hg0").await, "OK");
        let live = send_rsp_command(&mut client, "g").await;
        assert_eq!(live.len(), 17 * 8);
        assert_eq!(&live[15 * 8..16 * 8], "00010008");
        assert_eq!(send_rsp_command(&mut client, "pf").await, "00010008");
        assert_eq!(send_rsp_command(&mut client, "p10").await, "00000001");
        assert_eq!(send_rsp_command(&mut client, "p11").await, "E01");
        assert_eq!(
            send_rsp_command(&mut client, "m8000000,4").await,
            "00000000"
        );
        assert_eq!(send_rsp_command(&mut client, "m8000000,0").await, "E01");
        assert_eq!(send_rsp_command(&mut client, "Z0,8000100,4").await, "OK");
        assert_eq!(send_rsp_command(&mut client, "z0,8000100,4").await, "OK");
        assert_eq!(send_rsp_command(&mut client, "Z0,20000100,2").await, "OK");
        assert_eq!(send_rsp_command(&mut client, "m20000100,2").await, "00be");
        target.regs.lock().unwrap()[15] = 0x20000100;
        assert_eq!(send_rsp_command(&mut client, "s").await, "T05thread:20;");
        assert_eq!(target.regs.lock().unwrap()[15], 0x20000102);
        assert_eq!(send_rsp_command(&mut client, "m20000100,2").await, "00be");
        assert_eq!(send_rsp_command(&mut client, "z0,20000100,2").await, "OK");
        assert_eq!(send_rsp_command(&mut client, "m20000100,2").await, "0000");
        assert_eq!(send_rsp_command(&mut client, "D").await, "OK");
        let mut done = [0u8; 1];
        assert_eq!(client.read(&mut done).await.unwrap(), 0);
    };
    let (clean, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(session, drive)
    })
    .await
    .unwrap();
    assert!(clean);
    assert_eq!(target.memory.lock().unwrap()[&0xe000_2008], 1);
}

#[tokio::test]
async fn rv32_rejects_incorrect_register_width_before_transport() {
    let target = Hart::default();
    let mut ctx = GdbSessionContext::default();
    for cmd in ["P1=12", "P1=0000000000"] {
        assert_eq!(
            handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
            "E01"
        );
    }
}

#[tokio::test]
async fn arm_memory_allows_last_byte_and_rejects_wrapping_transfers() {
    let target = ArmReplayTarget::default();
    arm_write_memory(&target, u32::MAX, &[42]).await.unwrap();
    assert!(arm_write_memory(&target, u32::MAX, &[1, 2]).await.is_err());
    assert!(arm_read_memory(&target, u32::MAX, 2).await.is_err());
    assert_eq!(arm_read_memory(&target, u32::MAX, 1).await.unwrap(), [42]);
}

#[tokio::test]
async fn arm_points_restore_only_owned_comparators_and_retain_failed_removal() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    let set = |addr: u32, value: u32| {
        for (i, b) in value.to_le_bytes().into_iter().enumerate() {
            target.memory.lock().unwrap().insert(addr + i as u32, b);
        }
    };
    set(0xe000_2000, 0x10000011);
    set(0xe000_2008, 0x10);
    set(0xe000_edfc, 2);
    let unavailable = "Z2,20000000,4";
    assert_eq!(
        handle_gdb_command(unavailable, unavailable.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    assert_eq!(arm_read_u32(&target, 0xe000_edfc).await.unwrap(), 2);
    set(0xe000_1000, 0x20000000);
    set(0xe000_1028, 6);
    set(0xe000_1030, 0xabc);
    for cmd in ["Z1,20000002,2", "Z2,20000000,4"] {
        assert_eq!(
            handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
            "OK"
        );
    }
    assert_eq!(
        arm_read_u32(&target, 0xe000_2008).await.unwrap(),
        0x20000003
    );
    set(0xe000_2008, 0x20001001);
    let remove = "z1,20000002,2";
    assert_eq!(
        handle_gdb_command(remove, remove.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    assert_eq!(ctx.arm_points.len(), 2);
    set(0xe000_2008, 0x20000003);
    let watch = "z2,20000000,4";
    set(0xe000_1038, 0);
    set(0xe000_1030, 0x20000300);
    assert_eq!(
        handle_gdb_command(watch, watch.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    assert_eq!(
        arm_read_u32(&target, 0xe000_1030).await.unwrap(),
        0x20000300
    );
    assert_eq!(ctx.arm_points.len(), 2);
    set(0xe000_1030, 0x20000000);
    for cmd in [remove, watch] {
        assert_eq!(
            handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
            "OK"
        );
    }
    assert!(ctx.arm_points.is_empty());
    assert_eq!(arm_read_u32(&target, 0xe000_2008).await.unwrap(), 0x10);
    assert_eq!(arm_read_u32(&target, 0xe000_1028).await.unwrap(), 6);
    assert_eq!(arm_read_u32(&target, 0xe000_1030).await.unwrap(), 0xabc);
    assert_eq!(arm_read_u32(&target, 0xe000_edfc).await.unwrap(), 2);
}

#[tokio::test]
async fn continue_steps_over_bkpt_and_waits_for_a_real_stop() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    target.regs.lock().unwrap()[15] = 0x20000100;
    let install = "Z0,20000100,2";
    assert_eq!(
        handle_gdb_command(install, install.as_bytes(), &target, &mut ctx).await,
        "OK"
    );
    assert_eq!(handle_gdb_command("c", b"c", &target, &mut ctx).await, "");
    assert!(ctx.awaiting_stop);
    assert_eq!(target.regs.lock().unwrap()[15], 0x20000102);
    assert_eq!(target.read_memory(0x20000100, 2).await.unwrap(), [0, 0xbe]);
    assert!(!target.control(6).await.unwrap());
    assert!(target.control(3).await.is_err());
    assert!(target.control(1).await.unwrap());
}

#[tokio::test]
async fn arm_pending_install_is_not_acknowledged_and_blocks_continue() {
    let target = ArmReplayTarget::default();
    let state = server();
    let (mut client, stream) = tokio::io::duplex(4096);
    let session = serve_session(stream, &target, &state);
    let drive = async {
        use tokio::io::AsyncWriteExt;
        let addr = 0x2000_0100;
        target
            .faults
            .lock()
            .unwrap()
            .extend([(addr, 0xbe00, true), (addr, 0, false)]);
        let z = "Z0,20000100,2";
        assert_eq!(send_rsp_command(&mut client, z).await, "E0E");
        // A new request, not retransmission of the first RSP packet.
        client.write_all(b"+").await.unwrap();
        assert_eq!(send_rsp_command(&mut client, z).await, "E0E");
        assert_eq!(send_rsp_command(&mut client, "c").await, "E0E");
        assert!(!target.running.load(Ordering::Relaxed));
        assert_eq!(send_rsp_command(&mut client, "z0,20000100,2").await, "OK");
        assert_eq!(send_rsp_command(&mut client, z).await, "OK");
        assert_eq!(send_rsp_command(&mut client, "D").await, "OK");
        assert_eq!(target.read_memory(addr, 2).await.unwrap(), [0, 0]);
    };
    let (clean, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(session, drive)
    })
    .await
    .unwrap();
    assert!(clean);
}

#[tokio::test]
async fn arm_detach_returns_error_until_owned_points_are_restored() {
    let target = ArmReplayTarget::default();
    let state = server();
    let (mut client, stream) = tokio::io::duplex(4096);
    let session = serve_session(stream, &target, &state);
    let drive = async {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let addr = 0x2000_0100;
        assert_eq!(send_rsp_command(&mut client, "Z0,20000100,2").await, "OK");
        target.faults.lock().unwrap().push_back((addr, 0, false));
        assert_eq!(send_rsp_command(&mut client, "D").await, "E0E");
        assert_eq!(target.read_memory(addr, 2).await.unwrap(), [0, 0xbe]);
        client.write_all(b"+").await.unwrap();
        assert_eq!(send_rsp_command(&mut client, "D").await, "OK");
        assert_eq!(target.read_memory(addr, 2).await.unwrap(), [0, 0]);
        assert_eq!(client.read(&mut [0]).await.unwrap(), 0);
    };
    let (clean, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(session, drive)
    })
    .await
    .unwrap();
    assert!(clean);
}

#[tokio::test]
async fn arm_disconnect_retains_failed_restore_on_original_ap() {
    let target = ArmReplayTarget::default();
    let state = server();
    let (mut client, stream) = tokio::io::duplex(4096);
    let session = serve_session(stream, &target, &state);
    let drive = async {
        assert_eq!(send_rsp_command(&mut client, "Z0,20000100,2").await, "OK");
        target
            .faults
            .lock()
            .unwrap()
            .push_back((0x2000_0100, 0, false));
        drop(client);
    };
    let (clean, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(session, drive)
    })
    .await
    .unwrap();
    assert!(!clean);
    let recovery = target.recovery.lock().unwrap().take().unwrap();
    assert_eq!(recovery.count(), 1);
    assert_eq!(recovery.ap(), 3);
    assert_eq!(target.read_memory(0x2000_0100, 2).await.unwrap(), [0, 0xbe]);
    let mut ctx = GdbSessionContext {
        arm_points: recovery.points,
        ..Default::default()
    };
    assert!(ctx.clean_points(&target).await);
    assert_eq!(target.read_memory(0x2000_0100, 2).await.unwrap(), [0, 0]);
}

#[tokio::test]
async fn arm_failed_rearm_does_not_resume_and_is_reported_pending() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    let addr = 0x2000_0100;
    target.regs.lock().unwrap()[15] = addr;
    let z = "Z0,20000100,2";
    assert_eq!(
        handle_gdb_command(z, z.as_bytes(), &target, &mut ctx).await,
        "OK"
    );
    target
        .faults
        .lock()
        .unwrap()
        .push_back((addr, 0xbe00, false));
    assert_eq!(
        handle_gdb_command("c", b"c", &target, &mut ctx).await,
        "E01"
    );
    assert_eq!(
        handle_gdb_command(z, z.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    assert!(!target.running.load(Ordering::Relaxed));
    assert_eq!(target.read_memory(addr, 2).await.unwrap(), [0, 0]);
    assert!(ctx.clean_points(&target).await);
}

#[tokio::test]
async fn arm_software_points_refuse_enabled_caches() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    target.memory.lock().unwrap().insert(0xe000_ed16, 2);
    let install = "Z0,20000100,2";
    assert_eq!(
        handle_gdb_command(install, install.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    assert!(ctx.arm_points.is_empty());
    assert_eq!(target.read_memory(0x2000_0100, 2).await.unwrap(), [0, 0]);
    target.memory.lock().unwrap().insert(0xe000_ed16, 0);
    assert_eq!(
        handle_gdb_command(install, install.as_bytes(), &target, &mut ctx).await,
        "OK"
    );
    target.memory.lock().unwrap().insert(0xe000_ed16, 1);
    assert_eq!(
        handle_gdb_command("c", b"c", &target, &mut ctx).await,
        "E0E"
    );
    assert!(!target.running.load(Ordering::Relaxed));
    assert!(ctx.clean_points(&target).await);
}

#[test]
fn arm_write_policy_requires_a_single_containing_ram_range_after_alignment() {
    assert!(!arm_ram_writable(&[], 0x2000_0000, 4));
    let ram = [(0x2000_0000, 0x2000_0020), (0x2000_0020, 0x2000_0028)];
    assert!(arm_ram_writable(&ram, 0x2000_001e, 2));
    assert!(!arm_ram_writable(&ram, 0x2000_001e, 3));
    assert!(!arm_ram_writable(&ram, 0x4000_0001, 1));
    assert!(!arm_ram_writable(
        &[(0x2000_0001, 0x2000_0020)],
        0x2000_0001,
        1
    ));
    assert!(!arm_ram_writable(
        &[(0x2000_0000, 0x2000_001f)],
        0x2000_001e,
        1
    ));
    assert!(!arm_ram_writable(&[(0xffff_fffc, 1 << 32)], u32::MAX, 2));
}

#[tokio::test]
async fn dwt_trace_is_shared_until_last_removal_and_restored_on_failure() {
    for original in [1, 0x01000001] {
        let target = ArmReplayTarget::default();
        let mut ctx = GdbSessionContext::default();
        let demcr = 0xe000_edfc;
        arm_write_u32(&target, demcr, original).await.unwrap();
        let first = "Z2,20000000,4";
        assert_eq!(
            handle_gdb_command(first, first.as_bytes(), &target, &mut ctx).await,
            "E0E"
        );
        assert_eq!(arm_read_u32(&target, demcr).await.unwrap(), original);
        arm_write_u32(&target, 0xe000_1000, 2 << 28).await.unwrap();
        for cmd in [first, "Z2,20000004,4", "z2,20000000,4"] {
            assert_eq!(
                handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
                "OK"
            );
            assert_eq!(
                arm_read_u32(&target, demcr).await.unwrap(),
                original | (1 << 24)
            );
        }
        assert!(ctx.clean_points(&target).await);
        assert_eq!(arm_read_u32(&target, demcr).await.unwrap(), original);
    }
}

#[tokio::test]
#[ignore = "requires GNU GDB with ARM support and loopback TCP"]
async fn live_arm_gnu_gdb() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mut cmd = std::process::Command::new(
        std::env::var("ARM_GDB").unwrap_or_else(|_| "gdb-multiarch".into()),
    );
    cmd.env("LC_ALL", "C")
        .args(["-nx", "-batch", "-iex", "set auto-load off"]);
    if let Ok(file) = std::env::var("RSP_LOG") {
        cmd.args(["-ex", &format!("set remotelogfile {file}")]);
    }
    for line in [
        "set architecture arm",
        "set remotetimeout 3",
        &format!("target remote {addr}"),
        "monitor reset halt",
        "monitor arm-context",
        "info threads",
        r#"thread apply all printf "REG %x %x\n", $pc, $sp"#,
        "thread 1",
        r#"printf "XPSR %x\n", $xpsr"#,
        "maintenance packet Z1,8000100,2",
        "maintenance packet z1,8000100,2",
        "maintenance packet Z2,20000000,4",
        "maintenance packet z2,20000000,4",
        "stepi",
        r#"printf "STEP %x\n", $pc"#,
        "set $pc = 0x1000",
        "set breakpoint always-inserted on",
        "maintenance packet Z1,8000100,2",
        "maintenance packet Z0,1002,4",
        "continue",
        r#"printf "FLASH %x\n", $pc"#,
        "maintenance packet s",
        "maintenance packet p0",
        "detach",
    ] {
        cmd.args(["-ex", line]);
    }
    let path = std::env::temp_dir().join(format!("probex-live-nrf-{}.json", std::process::id()));
    let target = ArmReplayTarget {
        cortex: Some(cortex_points::Options {
            profile: cortex_points::Profile {
                device: None,
                part: 0x52840,
                pages: 256,
            },
            software: false,
            path: path.clone(),
        }),
        ..Default::default()
    };
    for (a, v) in [
        (0xe000ed00, 0x410fc241),
        (0x10000100, 0x52840),
        (0x10000010, 4096),
        (0x10000014, 256),
        (0x10000060, 123),
        (0x4001e400, 1),
    ] {
        arm_write_u32(&target, a, v).await.unwrap();
    }
    let mut original = vec![255; 4096];
    original[..6].copy_from_slice(&[0, 0xbf, 0x4a, 0xf6, 0xcd, 0x30]);
    target.write_memory(0x1000, &original).await.unwrap();
    arm_write_u32(&target, 0xe000_2000, 0x10000011)
        .await
        .unwrap();
    arm_write_u32(&target, 0xe000_1000, 1 << 28).await.unwrap();
    let state = server();
    let gdb = tokio::task::spawn_blocking(move || cmd.output().unwrap());
    let serve = async {
        let (stream, _) = listener.accept().await.unwrap();
        stream.set_nodelay(true).unwrap();
        assert!(serve_session(stream, &target, &state).await);
    };
    let ((), out) =
        tokio::time::timeout(Duration::from_secs(15), async { tokio::join!(serve, gdb) })
            .await
            .unwrap();
    let out = out.unwrap();
    assert!(target.events.lock().unwrap().contains(&"reset"));
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    println!("{log}");
    assert!(out.status.success());
    for expected in [
        "Main",
        "Worker",
        "REG 8000100 20001000",
        "REG 200 1000",
        "XPSR 1000000",
        "unknown-core",
        "STEP 8000102",
        "FLASH 1002",
        "received: \"cdab0000\"",
    ] {
        assert!(log.contains(expected), "missing {expected}");
    }
    assert_eq!(log.matches("received: \"OK\"").count(), 6);
    assert!(!path.exists());
    assert_eq!(target.read_memory(0x1000, 4096).await.unwrap(), original);
    assert_eq!(arm_read_u32(&target, 0xe000_edfc).await.unwrap(), 0);
}

#[tokio::test]
async fn arm_monitor_reset_and_control_follow_script_hooks() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    let reset = "qRcmd,72657365742068616c74";
    assert_eq!(
        handle_gdb_command(reset, reset.as_bytes(), &target, &mut ctx).await,
        "OK"
    );
    ctx.trace_owned = true;
    assert_eq!(
        handle_gdb_command(reset, reset.as_bytes(), &target, &mut ctx).await,
        "E0E"
    );
    ctx.trace_owned = false;
    target.fail_go.store(true, Ordering::SeqCst);
    assert_eq!(
        handle_gdb_command("c", b"c", &target, &mut ctx).await,
        "E01"
    );
    assert!(!target.running.load(Ordering::SeqCst));
    target.fail_go.store(false, Ordering::SeqCst);
    assert!(target.control(3).await.unwrap());
    assert_eq!(*target.events.lock().unwrap(), ["reset", "go", "halt"]);
}

#[tokio::test]
async fn thumb_gdb_fpb_and_bkpt_simulate_and_guard_lost_step_receipts() {
    for (addr, fail) in [
        (0x08000100u32, false),
        (0x20000100, false),
        (0x20000100, true),
    ] {
        let target = ArmReplayTarget::default();
        let mut ctx = GdbSessionContext::default();
        target.regs.lock().unwrap()[15] = addr;
        if addr < 0x20000000 {
            target.memory.lock().unwrap().insert(0xe0002000, 0x11);
        }
        target.write_memory(addr, &[1, 0x30]).await.unwrap();
        let install = format!("Z0,{addr:x},2");
        assert_eq!(
            handle_gdb_command(&install, install.as_bytes(), &target, &mut ctx).await,
            "OK"
        );
        target.memory.lock().unwrap().insert(0xe000_ed30, 2);
        if fail {
            target
                .faults
                .lock()
                .unwrap()
                .push_back((0xe000_ed30, 2, false));
        }
        let result = handle_gdb_command("s", b"s", &target, &mut ctx).await;
        if fail {
            assert_eq!(result, "E0E");
            assert_eq!(
                handle_gdb_command("c", b"c", &target, &mut ctx).await,
                "E0E"
            );
        } else {
            assert_eq!(result, "S05");
        }
        assert_eq!(target.regs.lock().unwrap()[0], 1);
        assert_eq!(target.regs.lock().unwrap()[15], addr + 2);
        assert!(ctx.clean_points(&target).await);
        assert_eq!(target.read_memory(addr, 2).await.unwrap(), [1, 0x30]);
    }
}

#[tokio::test]
async fn thumb_continue_preserves_adjacent_point_and_does_not_repeat_script_hooks() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    let pc = 0x20000100;
    target.regs.lock().unwrap()[15] = pc;
    target.write_memory(pc, &[1, 0x30, 2, 0x30]).await.unwrap();
    for cmd in ["Z0,20000100,2", "Z0,20000102,2"] {
        assert_eq!(
            handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
            "OK"
        );
    }
    target.memory.lock().unwrap().insert(0xe000_ed30, 2);
    assert_eq!(handle_gdb_command("c", b"c", &target, &mut ctx).await, "");
    assert_eq!(target.regs.lock().unwrap()[15], pc + 2);
    assert_eq!(target.regs.lock().unwrap()[0], 1);
    assert_eq!(target.read_memory(pc, 4).await.unwrap(), [0, 0xbe, 0, 0xbe]);
    assert_eq!(*target.events.lock().unwrap(), ["go"]);
    assert!(ctx.clean_points(&target).await);
    assert_eq!(target.read_memory(pc, 4).await.unwrap(), [1, 0x30, 2, 0x30]);
}

#[tokio::test]
async fn cortex_flash_rsp_uses_saved_thumb2_and_recovers_on_detach() {
    for software in [true, false] {
        let path =
            std::env::temp_dir().join(format!("probex-nrf-{}-{software}.json", std::process::id()));
        let target = ArmReplayTarget {
            cortex: Some(cortex_points::Options {
                profile: cortex_points::Profile {
                    device: None,
                    part: 0x52840,
                    pages: 256,
                },
                software,
                path: path.clone(),
            }),
            ..Default::default()
        };
        let mut ctx = GdbSessionContext::default();
        for (a, v) in [
            (0xe000ed00, 0x410fc241),
            (0x10000100, 0x52840),
            (0x10000010, 4096),
            (0x10000014, 256),
            (0x10000060, 123),
            (0x4001e400, 1),
        ] {
            arm_write_u32(&target, a, v).await.unwrap();
        }
        let mut original = vec![255; 4096];
        original[2..10].copy_from_slice(&[0x4a, 0xf6, 0xcd, 0x30, 1, 0x68, 0xab, 0xcd]);
        target.write_memory(0x1000, &original).await.unwrap();
        for cmd in ["Z0,1002,4", "Z0,1006,2"] {
            assert_eq!(
                handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
                "OK"
            );
        }
        assert!(!path.exists());
        arm_write_u32(&target, 0xe000ed00, 0x410fd220)
            .await
            .unwrap();
        assert_eq!(
            handle_gdb_command("c", b"c", &target, &mut ctx).await,
            "E0E"
        );
        assert!(!path.exists());
        assert_eq!(target.read_memory(0x1000, 4096).await.unwrap(), original);
        arm_write_u32(&target, 0xe000ed00, 0x410fc241)
            .await
            .unwrap();
        assert_eq!(handle_gdb_command("c", b"c", &target, &mut ctx).await, "");
        assert!(path.exists());
        assert_eq!(
            target.read_memory(0x1002, 6).await.unwrap(),
            [0, 0xbe, 0xcd, 0x30, 0, 0xbe]
        );
        target.running.store(false, Ordering::Relaxed);
        target.regs.lock().unwrap()[15] = 0x1002;
        target.memory.lock().unwrap().insert(0xe000ed30, 2);
        ctx.awaiting_stop = false;
        assert_eq!(
            handle_gdb_command("m1002,6", b"m1002,6", &target, &mut ctx).await,
            "4af6cd300168"
        );
        assert_eq!(
            handle_gdb_command("s", b"s", &target, &mut ctx).await,
            "S05"
        );
        assert_eq!(target.regs.lock().unwrap()[0], 0xabcd);
        assert_eq!(target.regs.lock().unwrap()[15], 0x1006);
        assert!(path.exists());
        if software {
            target.memory.lock().unwrap().insert(0x1008, 12);
            assert_eq!(
                handle_gdb_command("D", b"D", &target, &mut ctx).await,
                "E0E"
            );
            assert!(path.exists());
            target.memory.lock().unwrap().insert(0x1008, 0xab);
        } else {
            assert_eq!(arm_read_u32(&target, 0xe000ed30).await.unwrap(), 0);
            assert_eq!(
                handle_gdb_command("s", b"s", &target, &mut ctx).await,
                "S05"
            );
            assert_eq!(target.regs.lock().unwrap()[15], 0x1008);
            assert!(!path.exists());
            assert_eq!(target.read_memory(0x1000, 4096).await.unwrap(), original);
        }
        assert_eq!(handle_gdb_command("D", b"D", &target, &mut ctx).await, "OK");
        assert!(!path.exists());
        assert_eq!(target.read_memory(0x1000, 4096).await.unwrap(), original);
    }
}

#[tokio::test]
async fn armv8m_gdb_preserves_fpb_and_refuses_ambiguous_sram_patches() {
    for (cpuid, pfr1, simulate) in [
        (0x410cd200, 0, false),
        (0x410fd210, 0x210, false),
        (0x410fd210, 0x200, true),
        (0x410fd230, 0x200, false),
        (0x410fd220, 0x200, false),
        (0x630fd240, 0x200, false),
        (0x630fd250, 0x200, false),
    ] {
        let target = ArmReplayTarget::default();
        let mut ctx = GdbSessionContext::default();
        arm_write_u32(&target, 0xe000ed00, cpuid).await.unwrap();
        arm_write_u32(&target, 0xe000ed44, pfr1).await.unwrap();
        arm_write_u32(&target, 0xe0002000, 0x10000011)
            .await
            .unwrap();
        arm_write_u32(&target, 0x08000100, 0x3001).await.unwrap();
        let cmd = "Z1,8000100,2";
        assert_eq!(
            handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
            "OK"
        );
        if !simulate {
            let cmd = "Z0,20000100,2";
            assert_eq!(
                handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
                "E0E"
            );
            assert_eq!(arm_read_u32(&target, 0x20000100).await.unwrap(), 0);
        }
        target.memory.lock().unwrap().insert(0xe000ed30, 2);
        assert_eq!(
            handle_gdb_command("s", b"s", &target, &mut ctx).await,
            "S05"
        );
        assert_eq!(target.regs.lock().unwrap()[0], u32::from(simulate));
        assert_eq!(arm_read_u32(&target, 0xe0002008).await.unwrap(), 0x08000101);
    }
}

#[tokio::test]
async fn arm_context_monitor_observes_active_limit_without_writes() {
    let target = ArmReplayTarget::default();
    arm_write_u32(&target, 0xe000_ed00, 0x410fd210)
        .await
        .unwrap();
    arm_write_u32(&target, 0xe000_ed44, 0x200).await.unwrap();
    let mut ctx = GdbSessionContext::default();
    let cmd = format!("qRcmd,{}", bytes_to_hex(b"arm-context"));
    for (limit, status) in [(0x20001000, "ok"), (0x20001008, "stack-limit")] {
        let before = {
            let mut regs = target.regs.lock().unwrap();
            regs[14] = 0x80001;
            regs[17] = regs[13];
            regs[30] = limit;
            *regs
        };
        let reply = handle_gdb_command(&cmd, cmd.as_bytes(), &target, &mut ctx).await;
        let report: serde_json::Value =
            serde_json::from_slice(&rsp::hex(reply.as_bytes()).unwrap()).unwrap();
        assert_eq!(report["status"], status);
        assert_eq!(
            report["limit"].as_u64(),
            (status == "ok").then_some(u64::from(limit))
        );
        assert_eq!(report["sp"].is_null(), status != "ok");
        assert_eq!(*target.regs.lock().unwrap(), before);
    }
}

#[tokio::test]
async fn arm_context_monitor_samples_mem_ap_and_predicate_without_writes() {
    let target = ArmReplayTarget::default();
    for (a, v) in [
        (0xe000_ed00, 0x410fd220),
        (0xe000_ef44, 0x200),
        (0xe000_ed14, 1 << 19),
        (0xe000_efb8, 3),
    ] {
        arm_write_u32(&target, a, v).await.unwrap();
    }
    let before = {
        let mut regs = target.regs.lock().unwrap();
        regs[14] = 0x8000101;
        regs[17] = regs[13];
        regs[24] = regs[13];
        regs[16] |= (1 << 21) | 0x4000;
        regs[20] = 0xf4000000;
        regs[0x24] = 0xa51234;
        regs[0x21] = 3 << 16;
        *regs
    };
    for pfr in [0x200, 0x230] {
        arm_write_u32(&target, 0xe000_ed44, pfr).await.unwrap();
        let reply = arm_context_report(&target).await.unwrap();
        let report: serde_json::Value =
            serde_json::from_slice(&rsp::hex(reply.as_bytes()).unwrap()).unwrap();
        assert_eq!(report["status"], "ok");
        assert_eq!(report["registerContext"], false);
        assert_eq!(report["loopState"], "hidden-branch-state");
        assert_eq!(report["hardwareReason"], "bti-landing-pad");
        assert_eq!(report["itIciEci"], 0x40);
        assert_eq!(report["pacBtiControl"], 15);
        if pfr == 0x200 {
            assert_eq!(report["vpr"], 0xa51234);
            assert_eq!(report["ltpSize"], 3);
        } else {
            assert_eq!(report["memAp"], "non-secure");
            assert_eq!(report["vectorState"], "unverified-owner");
            assert!(report["vpr"].is_null());
        }
        assert_eq!(*target.regs.lock().unwrap(), before);
    }
}

#[tokio::test]
async fn debug_flm_rsp_uses_catalog_and_quarantines_failed_loader() {
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let d = catalog
        .devices
        .iter()
        .find(|d| d.name == "STM32F303C8" && !d.banks.is_empty())
        .unwrap();
    let download = crate::cortex_patch::download_binding(&catalog, d, &d.banks[0]).unwrap();
    let d = catalog
        .devices
        .iter()
        .find(|d| d.name == "LPC54005" && !d.banks.is_empty())
        .unwrap();
    let xip = crate::cortex_patch::download_binding(&catalog, d, &d.banks[0]).unwrap();
    for (name, part) in [
        ("LPC54005", xip.part),
        ("STM32F303C8", download.part),
        ("STM32F103C8", 0x410),
        ("STM32F401CC", 0x423),
        ("STM32F205RG", 0x411),
        ("STM32F407VG", 0x413),
        ("STM32F722ZE", 0x452),
        ("STM32F745ZG", 0x449),
        ("STM32F746ZG", 0x449),
        ("STM32F429ZI", 0x419),
        ("STM32F765BG", 0x451),
        ("GD32F130C8", 0x2410),
        ("GD32E230C8", 0x3410),
        ("STM32F030C8", 0x440),
        ("GD32F103ZG", 0x1430),
        ("STM32F103ZG", 0x430),
        ("AT32F415C8T7", 0x7e07),
        ("AT32F415R8T7-7", 0x7e07),
        ("MKL25Z128xxx4", 0x2515),
        ("MKL46Z256xxx4", 0x4616),
        ("MKL26Z256xxx4", 0x2616),
        ("K32L2B11VFM0A", 0x4116),
        ("K32L2B21VFT0A", 0x4117),
        ("K32L2B31VLH0A", 0x4118),
        ("AT32F423C8T7", 0xae07),
        ("AT32F421C8T7", 0x8e06),
        ("AT32F425C8T7", 0x9e06),
    ] {
        let dual = matches!(part, 0x1430 | 0x430);
        let points = match part {
            p if p == xip.part => [0x10000004, 0x10001004],
            0x419 => [0x080ffffc, 0x08100000],
            0x2515 | 0x2616 | 0x4616 | 0x4116..=0x4118 => [0x804, 0xc04],
            0x430 => [0x0807fffc, 0x080807fc],
            0x1430 => [0x0807fffc, 0x08080ffc],
            _ => [0x08000004, 0x08000404],
        };
        let commands = points.map(|a| format!("Z0,{a:x},2"));
        for (fail, late) in [(false, false), (true, false)] {
            if late && part != xip.part {
                continue;
            }
            let path = std::env::temp_dir().join(format!(
                "probex-flm-{name}-{}-{fail}-{late}.json",
                std::process::id()
            ));
            let target = ArmReplayTarget {
                cortex: Some(cortex_points::Options {
                    profile: cortex_points::Profile {
                        device: Some(name.into()),
                        part,
                        pages: if part == xip.part {
                            xip.pages()
                        } else if part == download.part {
                            download.pages()
                        } else {
                            crate::cortex_patch::binding(name).unwrap().1
                        },
                    },
                    software: true,
                    path: path.clone(),
                }),
                wire: Some(Mutex::new(
                    crate::cortex_engine::tests::mock_hil::flash_patch_wire(fail && !late, name),
                )),
                fail_final_read: AtomicBool::new(late),
                ..Default::default()
            };
            let mut ctx = GdbSessionContext::default();
            for (cmd, expected) in [
                ("Z0,0,2", "E0E"),
                (
                    if part == 0x419 {
                        "Z0,8200000,2"
                    } else if dual || matches!(part, 0x411 | 0x413 | 0x449 | 0x451) {
                        "Z0,8100000,2"
                    } else if part == 0x452 {
                        "Z0,8080000,2"
                    } else if part == 0x423 {
                        "Z0,8040000,2"
                    } else {
                        "Z0,8010000,2"
                    },
                    "E0E",
                ),
                (commands[0].as_str(), "OK"),
                (commands[1].as_str(), "OK"),
            ] {
                assert_eq!(
                    handle_gdb_command(cmd, cmd.as_bytes(), &target, &mut ctx).await,
                    expected
                );
            }
            let result = ctx.cortex.update(&target, false).await;
            if fail {
                if late {
                    assert_eq!(result, Err("Injected lost final read".into()));
                } else if part == xip.part {
                    assert!(
                        matches!(&result, Err(e) if e.contains("XIP mapping changed")),
                        "{result:?}"
                    );
                }
                assert!(result.is_err());
                assert!(ctx.cortex.uncertain);
                assert_eq!(
                    handle_gdb_command("c", b"c", &target, &mut ctx).await,
                    "E01"
                );
                assert!(ctx.cortex.update(&target, true).await.is_err());
                let pending = path.with_extension("pending");
                assert!(pending.exists());
                if dual || part == 0x419 {
                    assert_eq!(target.read_memory(points[0], 2).await.unwrap(), [0, 190]);
                    let backup: serde_json::Value =
                        serde_json::from_slice(&std::fs::read(&pending).unwrap()).unwrap();
                    for (addr, n) in if dual {
                        [
                            (0x0807f800u32, 2048),
                            (0x08080000, if part == 0x430 { 2048 } else { 4096 }),
                        ]
                    } else {
                        [(0x080e0000, 131072), (0x08100000, 16384)]
                    } {
                        assert_eq!(
                            backup["journal"]["original"][addr.to_string()]
                                .as_array()
                                .unwrap()
                                .len(),
                            n
                        );
                    }
                }
                std::fs::remove_file(pending).unwrap();
            } else {
                result.unwrap();
                assert!(path.exists());
                for a in points {
                    assert_eq!(target.read_memory(a, 2).await.unwrap(), [0, 190]);
                    assert_eq!(ctx.cortex.original(a), Some(0x101));
                    let mut bytes = [0, 190];
                    ctx.cortex.overlay(a, &mut bytes);
                    assert_eq!(bytes, [1, 1]);
                }
                ctx.cortex.update(&target, true).await.unwrap();
                assert!(!path.exists());
                for a in points {
                    assert_eq!(target.read_memory(a, 2).await.unwrap(), [1, 1]);
                }
                if dual {
                    assert_eq!(
                        target.read_memory(0x0807f800, 6144).await.unwrap(),
                        vec![1; 6144]
                    );
                }
                assert_eq!(
                    target
                        .read_memory(
                            if part == xip.part {
                                xip.base
                            } else if matches!(part, 0x2515 | 0x2616 | 0x4616 | 0x4116..=0x4118) {
                                0x800
                            } else {
                                0x08000000
                            },
                            2048
                        )
                        .await
                        .unwrap(),
                    vec![1; 2048]
                );
            }
        }
    }
}

#[test]
fn rsp_accepts_exactly_the_advertised_flash_geometry() {
    use super::cortex_points::Profile;
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let mut checked = 0;
    let mut added = 0;
    for device in &catalog.devices {
        for bank in &device.banks {
            if matches!(
                device.name.as_str(),
                "CY8C624ABZI-S2D44"
                    | "MIMXRT1051"
                    | "MIMXRT1052"
                    | "N32H760xIx7"
                    | "N32H762xIx7"
                    | "N32H765xIx7"
            ) {
                let g = crate::cortex_patch::download_binding(&catalog, device, bank).unwrap();
                let p = Profile {
                    device: Some(device.name.clone()),
                    part: g.part,
                    pages: g.pages(),
                };
                assert!(p.valid() && p.contains(g.start()) && p.contains(g.base + g.size - 2));
                assert_eq!(p.ap(), device.ap);
                assert!(!p.contains(g.base + g.size));
                assert!(!Profile { pages: 1, ..p }.valid());
                added += 1;
            }
            let Some(binding) =
                probex_cortex::programmer::DebugTarget::resolve(&catalog, device, bank)
            else {
                continue;
            };
            let mut profile = Profile {
                device: Some(device.name.clone()),
                part: binding.part().into(),
                pages: bank.size.unwrap() / binding.loader().regions[0].1,
            };
            assert!(profile.valid(), "{}", device.name);
            let first = bank.start.max(2048);
            assert!(
                profile.contains(first) && profile.contains(bank.start + bank.size.unwrap() - 2)
            );
            assert!(
                !profile.contains(first - 2) && !profile.contains(bank.start + bank.size.unwrap())
            );
            profile.pages += 1;
            assert!(!profile.valid(), "{}", device.name);
            checked += 1;
        }
    }
    assert_eq!(added, 7);
    assert_eq!(checked, 1012 + crate::cortex_patch::page_admissions().len());
}

#[tokio::test]
async fn swd_monitor_requires_stopped_session_and_valid_count() {
    let target = ArmReplayTarget::default();
    let mut ctx = GdbSessionContext::default();
    for (count, running, expected) in [
        (513, false, bytes_to_hex(b"checked\n")),
        (0, false, "E01".into()),
        (513, true, "E0E".into()),
    ] {
        ctx.awaiting_stop = running;
        let cmd = format!(
            "qRcmd,{}",
            bytes_to_hex(format!("swd-check {count}").as_bytes())
        );
        assert_eq!(
            handle_gdb_command(&cmd, cmd.as_bytes(), &target, &mut ctx).await,
            expected
        );
    }
}
