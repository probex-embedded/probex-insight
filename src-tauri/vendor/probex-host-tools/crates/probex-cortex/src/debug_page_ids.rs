// SPDX-License-Identifier: BSD-3-Clause
fn page_identity(
    name: &str,
    controller: &str,
    device: (&str, u16, u32),
    kib: u16,
    unit: u32,
    lpm: bool,
) -> bool {
    matches!(
        (name, controller, device, kib, unit, lpm),
        (
            "at415-2",
            "slib-page",
            ("AT32F415RCT7", 0x7240, 0x70030240),
            256,
            2048,
            false
        ) | (
            "at415-2",
            "slib-page",
            ("AT32F415CCT7", 0x7241, 0x70030241),
            256,
            2048,
            false
        ) | (
            "at415-2",
            "slib-page",
            ("AT32F415KCU7-4", 0x7242, 0x70030242),
            256,
            2048,
            false
        ) | (
            "at415-2",
            "slib-page",
            ("AT32F415RCT7-7", 0x7243, 0x70030243),
            256,
            2048,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415RBT7", 0x71c4, 0x700301c4),
            128,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415CBT7", 0x71c5, 0x700301c5),
            128,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415KBU7-4", 0x71c6, 0x700301c6),
            128,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415RBT7-7", 0x71c7, 0x700301c7),
            128,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415R8T7", 0x7108, 0x70030108),
            64,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415C8T7", 0x7109, 0x70030109),
            64,
            1024,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415K8U7-4", 0x710a, 0x7003010a),
            64,
            1024,
            false
        ) | (
            "at415-2",
            "slib-page",
            ("AT32F415CCU7", 0x724c, 0x7003024c),
            256,
            2048,
            false
        ) | (
            "at415-1",
            "slib-page",
            ("AT32F415CBU7", 0x71cd, 0x700301cd),
            128,
            1024,
            false
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421C8T7", 0x8100, 0x50020100),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K8T7", 0x8101, 0x50020101),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K8U7", 0x8102, 0x50020102),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K8U7-4", 0x8103, 0x50020103),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F8U7", 0x8104, 0x50020104),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F8P7", 0x8105, 0x50020105),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421C6T7", 0x8086, 0x50020086),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K6T7", 0x8087, 0x50020087),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K6U7", 0x8088, 0x50020088),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K6U7-4", 0x8089, 0x50020089),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F6U7", 0x808a, 0x5002008a),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F6P7", 0x808b, 0x5002008b),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421C4T7", 0x800c, 0x5001000c),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K4T7", 0x800d, 0x5001000d),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K4U7", 0x800e, 0x5001000e),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421K4U7-4", 0x800f, 0x5001000f),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F4U7", 0x8010, 0x50010010),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421F4P7", 0x8011, 0x50010011),
            16,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421G8U7", 0x8112, 0x50020112),
            64,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421G6U7", 0x8093, 0x50020093),
            32,
            1024,
            true
        ) | (
            "at421-1",
            "slib-lpm",
            ("AT32F421G4U7", 0x8014, 0x50010014),
            16,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425R8T7", 0x9100, 0x50092100),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425R6T7", 0x9081, 0x50092081),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425R8T7-7", 0x9103, 0x50092103),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425R6T7-7", 0x9084, 0x50092084),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425C8T7", 0x9106, 0x50092106),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425C6T7", 0x9087, 0x50092087),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425C8U7", 0x9109, 0x50092109),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425C6U7", 0x908a, 0x5009208a),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425K8T7", 0x910c, 0x5009210c),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425K6T7", 0x908d, 0x5009208d),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425K8U7-4", 0x910f, 0x5009210f),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425K6U7-4", 0x9090, 0x50092090),
            32,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425F8P7", 0x9112, 0x50092112),
            64,
            1024,
            true
        ) | (
            "at425-1",
            "slib-lpm",
            ("AT32F425F6P7", 0x9093, 0x50092093),
            32,
            1024,
            true
        ) | (
            "kl25",
            "ftfa",
            ("MKL25Z128xxx4", 0x2515, 0x25150000),
            128,
            1024,
            false
        ) | (
            "kl46",
            "ftfa",
            ("MKL46Z256xxx4", 0x4616, 0x46160000),
            256,
            1024,
            false
        )
    )
}
