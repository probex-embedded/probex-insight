// SPDX-License-Identifier: BSD-3-Clause
// One recording per workbench. Only files created by this process can be read.
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    sync::Mutex,
};
use tauri::Manager;

#[derive(Default)]
pub struct TraceFile(Mutex<Option<(String, File)>>);

#[tauri::command]
pub fn trace_io(
    app: tauri::AppHandle,
    state: tauri::State<TraceFile>,
    id: String,
    op: String,
    offset: u64,
    count: u64,
    data: String,
) -> Result<String, String> {
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) || data.len() > 2_000_000 {
        return Err("Invalid trace request".into());
    }
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    let run = || -> std::io::Result<String> {
        if op == "create" {
            let dir = app
                .path()
                .app_local_data_dir()
                .map_err(std::io::Error::other)?
                .join("traces");
            std::fs::create_dir_all(&dir)?;
            let path = dir.join(format!("{id}.csv"));
            let mut f = OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .open(&path)?;
            f.write_all(data.as_bytes())?;
            *guard = Some((id.clone(), f));
            return Ok(path.display().to_string());
        }
        let (_, f) = guard
            .as_mut()
            .filter(|(key, _)| key == &id)
            .ok_or_else(|| std::io::Error::other("Trace session changed"))?;
        match op.as_str() {
            "append" => {
                if f.seek(SeekFrom::End(0))? != offset {
                    return Err(std::io::Error::other("Trace offset mismatch"));
                }
                f.write_all(data.as_bytes())?;
                Ok(String::new())
            }
            "read" if count <= 2_000_000 => {
                f.seek(SeekFrom::Start(offset))?;
                let mut buf = vec![0; count as usize];
                f.read_exact(&mut buf)?;
                String::from_utf8(buf).map_err(std::io::Error::other)
            }
            "export" => {
                let dir = app.path().download_dir().map_err(std::io::Error::other)?;
                std::fs::create_dir_all(&dir)?;
                let path = dir.join(format!(
                    "ProbeX-{}-{}.csv",
                    &id[..12],
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis()
                ));
                let mut out = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&path)?;
                f.rewind()?;
                if std::io::copy(&mut f.take(offset), &mut out)? != offset {
                    return Err(std::io::Error::other("Short trace"));
                }
                out.write_all(data.as_bytes())?;
                out.sync_all()?;
                Ok(path.display().to_string())
            }
            _ => Err(std::io::Error::other("Invalid trace operation")),
        }
    };
    let mut run = run;
    run().map_err(|e| e.to_string())
}
