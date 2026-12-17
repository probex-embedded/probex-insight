// SPDX-License-Identifier: BSD-3-Clause

//! Direct USB, PLUS RV72 wired to CH32X315 with SWIO and SWCLK.
//! Temporarily switches wire modes. No application halt or memory write.
use probex_proto::{
    ClientError, DaemonError, LeaseKind, SessionConfig, TransportType, TransportTypeOrDefault,
    WchTarget,
};
use probex_runtime::{RuntimeClient, TargetLink};

#[test]
#[ignore = "requires PROBEX_PLUS_HANDLE and CH32X315"]
fn plus_wch_ceiling_exact_and_auto() {
    let probe = std::env::var("PROBEX_PLUS_HANDLE").expect("explicit BUS:ADDR required");
    let mut runtime = RuntimeClient::open();
    assert!(runtime
        .list_probes()
        .unwrap()
        .iter()
        .any(|p| p.id == probe && p.product.as_deref() == Some("ProbeX PLUS")));
    let open = |wire, clock_hz| {
        runtime.open_riscv_target(
            &probe,
            0,
            LeaseKind::Human,
            SessionConfig {
                transport: TransportTypeOrDefault(wire),
                clock_hz,
                wch_target: Some(WchTarget::CH32X315),
                ..Default::default()
            },
        )
    };
    let verify = |wire, request, expected| {
        let session = open(wire, request).unwrap();
        let hz = session.clock_hz();
        let link = session.wch_link().unwrap();
        session.finish().unwrap();
        println!("{wire:?} request {request} Hz, configured {hz} Hz, {link}");
        assert_eq!(link.chip_id, Some(0x3150_0010));
        assert_eq!(link.requested_hz, request);
        assert_eq!(hz, expected);
    };
    verify(TransportType::WchSdi, 0, 8_000_000);
    verify(TransportType::WchRvswd, 29_000_000, 25_000_000);
    let link = TargetLink::Riscv {
        transport: TransportType::WchRvswd,
        hart: 0,
    };
    let session = runtime.open_target(&probe, link, 29_000_000).unwrap();
    assert_eq!(session.clock_hz(), 25_000_000);
    session.finish().unwrap();
    assert!(matches!(
        runtime.open_target_checked(&probe, link, 29_000_000, Some(WchTarget::CH32X315)),
        Err(ClientError::Daemon(DaemonError::InvalidArgument {message})) if message.contains("29000000")
    ));
    verify(TransportType::WchRvswd, 0, 30_000_000);
    verify(TransportType::WchSdi, 0, 8_000_000);
}
