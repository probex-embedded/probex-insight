// SPDX-License-Identifier: BSD-3-Clause

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BootSlot {
    #[default]
    Spl,
    UBoot,
    Fpga,
    Kernel,
    Rootfs,
}

impl BootSlot {
    pub const ALL: [Self; 5] = [
        Self::Spl,
        Self::UBoot,
        Self::Fpga,
        Self::Kernel,
        Self::Rootfs,
    ];

    pub fn at(offset: u32) -> Option<Self> {
        Self::ALL.into_iter().find(|slot| slot.start() == offset)
    }

    pub fn start(self) -> u32 {
        match self {
            Self::Spl => 0,
            Self::UBoot => 0x0010_0000,
            Self::Fpga => 0x0030_0000,
            Self::Kernel => 0x0120_0000,
            Self::Rootfs => 0x0272_0000,
        }
    }

    pub fn capacity(self) -> usize {
        let end = match self {
            Self::Spl => Self::UBoot.start(),
            Self::UBoot => 0x0020_0000, // The next MiB belongs to the U-Boot environment.
            Self::Fpga => Self::Kernel.start(),
            Self::Kernel => Self::Rootfs.start(),
            Self::Rootfs => 0x0800_0000,
        };
        (end - self.start()) as usize
    }

    pub fn filename(self) -> &'static str {
        match self {
            Self::Spl => "u-boot-splx4.sfp",
            Self::UBoot => "fit_spl_uboot.itb",
            Self::Fpga => "fit_spl_fpga.itb",
            Self::Kernel => "kernel.itb",
            Self::Rootfs => "core-image-minimal-arria10-rootfs.jffs2",
        }
    }

    pub fn formats(self) -> &'static [&'static str] {
        match self {
            Self::Spl => &["sfp"],
            Self::UBoot | Self::Fpga | Self::Kernel => &["itb"],
            Self::Rootfs => &["jffs2"],
        }
    }

    pub(super) fn prepare(self, mut bytes: Vec<u8>) -> Result<Vec<u8>, String> {
        let compatible = match self {
            Self::Spl => {
                bytes.len() == self.capacity()
                    && bytes
                        .chunks_exact(256 << 10)
                        .all(|copy| &copy[0x40..0x44] == b"AS01")
            }
            Self::UBoot => fit_has_image_type(&bytes, b"standalone\0") == Some(true),
            Self::Fpga => fit_has_image_type(&bytes, b"fpga\0") == Some(true),
            Self::Kernel => fit_has_image_type(&bytes, b"kernel\0") == Some(true),
            Self::Rootfs => bytes.starts_with(&[0x85, 0x19]),
        };
        if !compatible {
            return Err(format!(
                "Select a valid {} image for J23 at {:#010x}",
                self.filename(),
                self.start()
            ));
        }
        if self == Self::Rootfs {
            // Old JFFS2 nodes beyond a shorter image can still be seen at boot.
            bytes.resize(self.capacity(), 0xff);
        }
        Ok(bytes)
    }
}

// Inspect the FIT header's /images children. The actual image data may be
// embedded in the device tree or appended after its totalsize field.
fn fit_has_image_type(bytes: &[u8], expected: &[u8]) -> Option<bool> {
    if be32(bytes, 0)? != 0xd00d_feed {
        return None;
    }
    let header = bytes.get(..be32(bytes, 4)? as usize)?;
    let structure = be32(header, 8)? as usize;
    let strings = be32(header, 12)? as usize;
    let strings = header.get(strings..strings.checked_add(be32(header, 32)? as usize)?)?;
    let tree = header.get(structure..structure.checked_add(be32(header, 36)? as usize)?)?;

    #[derive(Default)]
    struct Image {
        matches_type: bool,
        inline_data: bool,
        position: Option<usize>,
        size: Option<usize>,
    }
    let mut image = Image::default();
    let mut depth = 0usize;
    let mut in_images = false;
    let mut found = false;
    let mut cursor = 0;
    loop {
        let token = be32(tree, cursor)?;
        cursor += 4;
        match token {
            1 => {
                let name_len = tree.get(cursor..)?.iter().position(|&byte| byte == 0)?;
                if depth == 1 {
                    in_images = tree.get(cursor..cursor + name_len)? == b"images";
                } else if in_images && depth == 2 {
                    image = Image::default();
                }
                cursor = (cursor + name_len + 1).next_multiple_of(4);
                depth += 1;
            }
            2 => {
                if in_images && depth == 3 {
                    if !image.inline_data {
                        let position = image.position?;
                        let size = image.size?;
                        if position < header.len()
                            || size == 0
                            || position.checked_add(size)? > bytes.len()
                        {
                            return None;
                        }
                    }
                    found |= image.matches_type;
                }
                depth = depth.checked_sub(1)?;
                if depth < 2 {
                    in_images = false;
                }
            }
            3 => {
                let size = be32(tree, cursor)? as usize;
                let name = be32(tree, cursor + 4)? as usize;
                cursor += 8;
                let end = cursor.checked_add(size)?;
                let value = tree.get(cursor..end)?;
                if in_images && depth == 3 {
                    let name = strings.get(name..)?.split(|&byte| byte == 0).next()?;
                    match name {
                        b"type" => image.matches_type = value == expected,
                        b"data" => image.inline_data = !value.is_empty(),
                        b"data-size" => image.size = Some(be32(value, 0)? as usize),
                        b"data-position" => image.position = Some(be32(value, 0)? as usize),
                        b"data-offset" => {
                            image.position = header
                                .len()
                                .next_multiple_of(4)
                                .checked_add(be32(value, 0)? as usize);
                        }
                        _ => (),
                    }
                }
                cursor = end.next_multiple_of(4);
            }
            4 => (), // FDT_NOP
            9 if depth == 0 => return Some(found),
            _ => return None,
        }
    }
}

fn be32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        bytes.get(offset..)?.first_chunk().copied()?,
    ))
}
