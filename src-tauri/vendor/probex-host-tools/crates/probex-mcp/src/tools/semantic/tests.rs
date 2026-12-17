// SPDX-License-Identifier: BSD-3-Clause

use super::*;

#[test]
fn armv6_and_baseline_do_not_expose_fault_registers() {
    assert!(!arm_profile(0xc60).fault_regs_present);
    assert!(!arm_profile(0xd20).fault_regs_present);
}

#[test]
fn m55_non_secure_debug_never_reads_secure_fault_registers() {
    let profile = arm_profile(0xd22);
    assert!(profile.trustzone);
    assert_eq!(arm_security_state(profile, Some(0), 0), "non_secure");
    assert!(!secure_fault_regs_accessible(
        profile,
        Some(1 << 16),
        "non_secure"
    ));
    assert!(secure_fault_regs_accessible(
        profile,
        Some(DHCSR_S_SDE),
        "secure"
    ));
    assert!(!secure_fault_regs_accessible(
        profile,
        Some(DHCSR_S_SDE),
        "non_secure"
    ));
}

#[test]
fn arm_peripheral_accesses_preserve_svd_width() {
    use std::sync::{Arc, Mutex};
    let payloads = Arc::new(Mutex::new(Vec::<Value>::new()));
    let captured = payloads.clone();
    let client = probex_runtime::RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::DaemonRpc { operation, payload } if operation == "arm_dap_batch" => {
            captured.lock().unwrap().push(payload.clone());
            IpcResponse::Json {
                value: json!({
                    "execution_packets": 1,
                    "completed": [{"ack": 1, "value": 0xab, "status": "Ok"}],
                    "failure": null
                }),
            }
        }
        _ => IpcResponse::Ok,
    });
    let mut ctx = McpContext::new(client, "ARM-TEST");
    let session = crate::state::ManagedSession {
        wch: None,
        id: SessionId(9),
        probe: "ARM-TEST".into(),
        arch: TargetArch::ArmSwd,
        transport: probex_proto::TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 2,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: Default::default(),
    };
    ctx.register_session(session);
    assert_eq!(
        session_target_for_core(&ctx, 9, CoreKey::ArmAp(2)).unwrap(),
        (TargetArch::ArmSwd, 10_000_000, 2)
    );

    let bytes = read_target_width(
        &mut ctx,
        9,
        TargetArch::ArmSwd,
        10_000_000,
        2,
        0x4000_0010,
        8,
    )
    .unwrap();
    assert_eq!(bytes, vec![0xab]);
    write_target_width(
        &mut ctx,
        9,
        TargetArch::ArmSwd,
        10_000_000,
        2,
        0x4000_0010,
        16,
        &[0x34, 0x12],
    )
    .unwrap();

    let payloads = payloads.lock().unwrap();
    let first = payloads[0]["ops"][0]["MemAp"].clone();
    let second = payloads[1]["ops"][0]["MemAp"].clone();
    assert_eq!(first["width"], 8);
    assert_eq!(first["read"], true);
    assert_eq!(second["width"], 16);
    assert_eq!(second["read"], false);
    assert_eq!(second["value"], 0x1234);
}

#[test]
fn flashing_new_elf_refreshes_cached_segger_rtt_address() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let first = tempfile::Builder::new()
        .prefix("rtt-a-")
        .suffix(".elf")
        .tempfile_in(root)
        .unwrap();
    std::fs::write(
        first.path(),
        include_bytes!("../../../tests/fixtures/rtt-a.dat"),
    )
    .unwrap();
    let second = tempfile::Builder::new()
        .prefix("rtt-b-")
        .suffix(".elf")
        .tempfile_in(root)
        .unwrap();
    std::fs::write(
        second.path(),
        include_bytes!("../../../tests/fixtures/rtt-b.dat"),
    )
    .unwrap();

    let client = probex_runtime::RuntimeClient::with_responder(|_, _| IpcResponse::Ok);
    let mut ctx = McpContext::new(client, "RTT-TEST").with_policy(
        probex_proto::AgentSafetyPolicy {
            allowed_artifact_roots: vec![root.to_path_buf()],
            ..Default::default()
        },
        crate::state::Toolset::Full,
        crate::state::ResponseTextMode::Summary,
    );
    let session = crate::state::ManagedSession {
        wch: None,
        id: SessionId(9),
        probe: "RTT-TEST".into(),
        arch: TargetArch::Riscv,
        transport: probex_proto::TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: Default::default(),
    };
    ctx.register_session(session);
    let loaded = handle_symbols_load(
        &mut ctx,
        &json!({"session_id":9,"core":{"hart":0},"elf_path":first.path()}),
    )
    .unwrap();
    assert_eq!(loaded["rtt_control_addr"], "0x00000020");

    let refreshed = refresh_symbols_after_flash(&mut ctx, 9, second.path()).unwrap();
    assert_eq!(refreshed, Some(0x40));
    assert_eq!(
        ctx.symbol_bindings
            .get(&(9, CoreKey::RiscvHart(0)))
            .unwrap()
            .rtt
            .as_ref()
            .unwrap()
            .address,
        0x40
    );
    assert_eq!(ctx.sessions.get(&9).unwrap().rtt_control_addr, Some(0x40));
}

#[test]
fn invalid_stack_pointer_is_unreadable() {
    assert!(!stack_aligned(0xdead_beef, 4));
    assert!(!stack_aligned(0, 8));
    assert!(stack_aligned(0x2000_1000, 4));
}
