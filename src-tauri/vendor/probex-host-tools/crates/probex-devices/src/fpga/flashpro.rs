// SPDX-License-Identifier: BSD-3-Clause

use roxmltree::Document;

const DIRECTORY_HEADER: &str = "<H<<<<<<<<<<<<<<\n";
const PAYLOAD_HEADER: &[u8] = b"<M<<<<<<<<<<<<<<\n";
const RECORD_PREFIX: usize = 20;

/// The FlashPro Express 2.0 Video Kit job contains a manifest, the external
/// SPI image, a programming-map archive and a settings record in that order.
pub(super) fn mpf300t_spi_image(job: &[u8], capacity: usize) -> Result<&[u8], String> {
    let layout = "Expected a FlashPro Express 2.0 MPF300T job with an external SPI image";
    let mut header = job.splitn(9, |&byte| byte == b'\n');
    if !header.next().is_some_and(|name| name.ends_with(b".job")) || header.next() != Some(b"2.0") {
        return Err(layout.into());
    }
    let directory_len = std::str::from_utf8(header.nth(5).ok_or(layout)?)
        .map_err(|_| layout)?
        .parse::<usize>()
        .map_err(|_| layout)?;
    let (directory, payload) = header
        .next()
        .and_then(|bytes| bytes.split_at_checked(directory_len))
        .ok_or(layout)?;
    let directory = std::str::from_utf8(directory)
        .ok()
        .and_then(|text| text.strip_prefix(DIRECTORY_HEADER))
        .ok_or(layout)?;
    let payload = payload.strip_prefix(PAYLOAD_HEADER).ok_or(layout)?;

    let mut entries = directory.lines().map(parse_entry);
    let (manifest, manifest_len) = entries.next().flatten().ok_or(layout)?;
    let (spi, spi_len) = entries.next().flatten().ok_or(layout)?;
    let (program, program_len) = entries.next().flatten().ok_or(layout)?;
    let (settings, settings_len) = entries.next().flatten().ok_or(layout)?;
    if manifest != "XML"
        || !program.ends_with(".ppd@prg")
        || !settings.ends_with(".pro@set")
        || entries.next().is_some()
        || spi_len > capacity
    {
        return Err(layout.into());
    }
    let (xml, rest) = payload.split_at_checked(manifest_len).ok_or(layout)?;
    let (spi_image, rest) = rest.split_at_checked(spi_len).ok_or(layout)?;
    let archive = rest.get(RECORD_PREFIX..).ok_or(layout)?;
    let (archive, rest) = archive.split_at_checked(program_len).ok_or(layout)?;
    if !archive.starts_with(b"PK\x03\x04")
        || rest.get(RECORD_PREFIX..).map(<[u8]>::len) != Some(settings_len)
    {
        return Err("FlashPro job record lengths do not match the payload".into());
    }

    let xml = std::str::from_utf8(xml).map_err(|_| "Invalid FlashPro manifest encoding")?;
    let doc = Document::parse(xml).map_err(|e| format!("Invalid FlashPro manifest: {e}"))?;
    let root = doc.root_element();
    let mut devices = root
        .children()
        .filter(|node| node.has_tag_name("devices"))
        .flat_map(|node| node.children().filter(|child| child.has_tag_name("device")));
    let device = devices.next().ok_or(layout)?;
    let field = |name| {
        device
            .children()
            .find(|node| node.has_tag_name(name))
            .and_then(|node| node.text())
    };
    if !root.has_tag_name("job_export")
        || devices.next().is_some()
        || field("deviceName") != Some("MPF300T")
    {
        return Err("FlashPro job must identify a single MPF300T".into());
    }
    let Some(filename) = field("spiFlashFileName").filter(|name| name.ends_with(".bin")) else {
        return Err("MPF300T manifest has no external SPI BIN".into());
    };
    if spi.strip_suffix("@spiflash") != Some(filename)
        || program.strip_suffix("@prg") != field("programmingFileName")
    {
        return Err("FlashPro job entries do not match the MPF300T manifest".into());
    }
    Ok(spi_image)
}

fn parse_entry(line: &str) -> Option<(std::borrow::Cow<'_, str>, usize)> {
    let mut fields = line.split('|');
    let name = urlencoding::decode(fields.next()?).ok()?;
    if fields.next() != Some("false") || fields.next() != Some("false") {
        return None;
    }
    let length = fields.next()?.parse().ok()?;
    (length > 0 && fields.next().is_none()).then_some((name, length))
}
