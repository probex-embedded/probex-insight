// SPDX-License-Identifier: BSD-3-Clause
use super::*;

#[derive(Default)]
struct Hart {
    points: Mutex<Vec<Vec<Point>>>,
    triggers: Mutex<Vec<(bool, Vec<u8>)>>,
    steps: Mutex<u32>,
    switched: AtomicBool,
}

impl Target for Hart {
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
            rv32::READ_CPU => {
                let len =
                    usize::from(body[0]) * usize::from(u16::from_le_bytes([body[1], body[2]]));
                Ok([0x13, 0, 0, 0].into_iter().cycle().take(len).collect())
            }
            _ => panic!("unexpected operation {op}"),
        }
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
