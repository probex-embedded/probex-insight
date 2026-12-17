// SPDX-License-Identifier: BSD-3-Clause
//! Replay RV32 stops against the same linked program used by the debugger.
//! Call PCs and spill offsets come from objdump, independent of our DWARF reader.
use super::*;

const SP: u32 = 0x8be00;

fn registers() -> [Option<u32>; 32] {
    let mut regs = [None; 32];
    regs[2] = Some(SP);
    regs[8] = Some(SP + 16);
    regs[9] = Some(101);
    regs[10] = Some(99);
    regs[11] = Some(100);
    regs
}

fn check_value(stop: &Stop, name: &str, raw: u32, label: &str) {
    let local = stop.local(name).expect("missing local");
    assert_eq!(local["raw"], raw, "{local}");
    assert_eq!(local["locationLabel"], label);
    assert_eq!(local["readOnly"], true);
}

fn check_scope(image: &Image, inner: u32, outer: u32) {
    let mut stack = [0; 32];
    stack[8..12].copy_from_slice(&17u32.to_le_bytes());
    stack[12..16].copy_from_slice(&42u32.to_le_bytes());
    let mut regs = registers();
    regs[8] = Some(SP + 32);
    // Use different register contents so a stale location cannot pass.
    regs[15] = Some(7);
    let before = image.stop(image.symbols["main"].0, regs, &stack);
    assert_eq!(
        before.local("moving_value").unwrap()["reason"],
        "outsideRange"
    );
    let stop = image.stop(inner, regs, &stack);
    assert_eq!(stop.frames[0].source_line, Some(38));
    assert_eq!(stop.frames[0].inline_calls[0].name, "hil_inline");
    assert_eq!(stop.local("scoped_value").unwrap()["raw"], 42);
    assert_eq!(stop.local("moving_value").unwrap()["locationLabel"], "x15");
    assert_eq!(stop.local("moving_value").unwrap()["raw"], 7);
    regs[10] = Some(7);
    regs[15] = Some(99);
    let stop = image.stop(outer, regs, &stack);
    assert_eq!(stop.frames[0].source_line, Some(66));
    assert!(stop.frames[0].inline_calls.is_empty());
    assert_eq!(stop.local("scoped_value").unwrap()["raw"], 17);
    assert_eq!(stop.local("moving_value").unwrap()["locationLabel"], "x10");
    assert_eq!(stop.local("moving_value").unwrap()["raw"], 7);
}

fn replay(bytes: &[u8], dwarf5: bool, scope: [u32; 2], calls: [u32; 2], dynamic: u32, relay: u32) {
    let obj = object::File::parse(bytes).unwrap();
    let section = if dwarf5 {
        ".debug_loclists"
    } else {
        ".debug_loc"
    };
    let locations = obj.section_by_name(section).unwrap();
    let data = locations.uncompressed_data().unwrap();
    assert!(!data.is_empty());
    assert_eq!(matches!(data, std::borrow::Cow::Owned(_)), dwarf5);
    let symbol = |name| obj.symbol_by_name(name).unwrap().address() as u32;
    let (image, _) = parse(bytes, 1).unwrap();
    assert!(image.symbols.contains_key("pxCurrentTCB"));
    check_scope(&image, scope[0], scope[1]);
    let pc = symbol("hil_parameter_pc");
    for (call, line, request, channel) in [(calls[0], 69, 41, 7), (calls[1], 70, 73, 9)] {
        let ra = call + 4;
        let mut stack = [0; 16];
        stack[8..12].copy_from_slice(&(SP + 48).to_le_bytes());
        stack[12..].copy_from_slice(&ra.to_le_bytes());
        let stop = image.stop(pc, registers(), &stack);
        assert_eq!(stop.frames[0].source_file.as_deref(), Some("checkpoint.c"));
        assert_eq!(stop.frames[0].source_line, Some(16));
        let caller = &stop.frames[1];
        assert_eq!(caller.function_name, "main");
        assert_eq!(caller.source_file.as_deref(), Some("main.c"));
        assert_eq!(caller.source_line, Some(line));
        assert_eq!(caller.address, call);
        assert_eq!(stop.plan.out, Some(ra));
        // The preceding AUIPC and the JALR belong to the same statement.
        let plan = image.plan(call - 4, None);
        assert_eq!(plan.line, [call - 4]);
        assert_eq!(plan.call, Some((call, ra)));
        check_value(&stop, "request", request, "entry");
        check_value(&stop, "channel", channel, "entry");
        let short = image.stop(pc, registers(), &stack[..15]);
        assert_eq!(short.frames.len(), 1);
        assert_eq!(short.plan.out, None);
        assert_eq!(short.local("request").unwrap()["reason"], "incomplete");
    }

    // hil_dynamic saved s1, s0 and ra. Its caller allocated a 128-byte
    // frame with cell at CFA-116 and the return to main at CFA-4.
    let mut stack = [0; 144];
    stack[4..8].copy_from_slice(&33u32.to_le_bytes());
    stack[8..12].copy_from_slice(&(SP + 144).to_le_bytes());
    stack[12..16].copy_from_slice(&(dynamic + 4).to_le_bytes());
    stack[28..32].copy_from_slice(&46u32.to_le_bytes());
    stack[140..].copy_from_slice(&(relay + 4).to_le_bytes());
    let stop = image.stop(symbol("hil_dynamic_pc"), registers(), &stack);
    assert_eq!(
        stop.frames
            .iter()
            .map(|f| f.function_name.as_str())
            .collect::<Vec<_>>(),
        ["hil_dynamic", "hil_relay", "main"]
    );
    check_value(&stop, "payload", 38, "entry");
    check_value(&stop, "slot", SP + 28, "entry");
    let cell = stop.frames[1]
        .locals
        .iter()
        .find(|x| x["name"] == "cell")
        .unwrap();
    assert_eq!(cell["address"], SP + 28);
    assert_eq!(cell["raw"], 46);

    let mut regs = registers();
    regs[10] = Some(7);
    let stop = image.stop(symbol("hil_piece_pc"), regs, &17u32.to_le_bytes());
    check_value(&stop, "split_value", (17 << 16) | 7, "pieces");
    assert_eq!(stop.local("partial_value").unwrap()["reason"], "incomplete");
}

#[test]
fn os_dwarf4() {
    replay(
        include_bytes!("../../tests/fixtures/freertos6750/Os-dwarf4.elf"),
        false,
        [0x1017a, 0x10186],
        [0x101b0, 0x101be],
        0x1011a,
        0x101d0,
    );
}
#[test]
fn o2_dwarf5_zlib() {
    replay(
        include_bytes!("../../tests/fixtures/freertos6750/O2-dwarf5.elf"),
        true,
        [0x101c2, 0x101d0],
        [0x10200, 0x10210],
        0x10160,
        0x10224,
    );
}
#[test]
fn o3_dwarf5_zlib() {
    replay(
        include_bytes!("../../tests/fixtures/freertos6750/O3-dwarf5.elf"),
        true,
        [0x101c2, 0x101d0],
        [0x10200, 0x10210],
        0x10160,
        0x10224,
    );
}

#[test]
fn shared_rv32_debug_contract() {
    let case: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/rv32-debug.json")).unwrap();
    let word = |key: &str| u32::try_from(case[key].as_u64().unwrap()).unwrap();
    let (image, _) = parse(
        include_bytes!("../../tests/fixtures/freertos6750/Os-dwarf4.elf"),
        1,
    )
    .unwrap();
    let mut regs = [None; 32];
    regs[2] = Some(word("sp"));
    regs[8] = Some(word("fp"));
    let mut stack = [0; 16];
    stack[8..12].copy_from_slice(&word("savedFp").to_le_bytes());
    stack[12..].copy_from_slice(&word("ra").to_le_bytes());
    let stop = image.stop(word("pc"), regs, &stack);
    assert_eq!(stop.frames[0].source_file.as_deref(), case["file"].as_str());
    assert_eq!(stop.frames[0].source_line, Some(word("line")));
    assert_eq!(stop.plan.out, Some(word("ra")));
    assert_eq!(stop.frames[1].sp, word("callerSp"));
    let encoding = g::Encoding {
        format: g::Format::Dwarf32,
        version: 4,
        address_size: 4,
    };
    for pair in case["locations"].as_array().unwrap() {
        let code: Vec<u8> = serde_json::from_value(pair[0].clone()).unwrap();
        let expr = g::Expression(R::new(&code, LittleEndian));
        let direct = match decode_storage(expr, encoding, true) {
            Storage::Direct(value) => value,
            _ => json!({}),
        };
        assert_eq!(direct, pair[1], "{code:?}");
    }
}
