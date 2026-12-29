// SPDX-License-Identifier: BSD-3-Clause
//! Append-only recording pages owned by the capturing WebView. No client paths.
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    sync::{Arc, Mutex},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    Manager, Webview,
};

const PAGE: usize = 512 * 1024;

struct Pages {
    file: File,
    entries: Vec<(u64, usize)>,
}

impl Pages {
    fn new() -> io::Result<Self> {
        Ok(Self {
            file: tempfile::tempfile()?,
            entries: Vec::new(),
        })
    }

    // Order on disk can differ from capture order when IPC requests overlap.
    fn append(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.is_empty() || data.len() > PAGE {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let offset = self.file.seek(SeekFrom::End(0))?;
        self.file.write_all(data)?;
        let key = self.entries.len();
        self.entries.push((offset, data.len()));
        Ok(key)
    }

    fn read(&mut self, key: usize) -> io::Result<Vec<u8>> {
        let &(offset, len) = self.entries.get(key).ok_or(io::ErrorKind::NotFound)?;
        self.file.seek(SeekFrom::Start(offset))?;
        let mut data = vec![0; len];
        self.file.read_exact(&mut data)?;
        Ok(data)
    }
}

struct Recording(Mutex<Pages>);
impl tauri::Resource for Recording {}

#[tauri::command]
pub fn scope_pages_open(webview: Webview) -> Result<u32, String> {
    let pages = Pages::new().map_err(|e| e.to_string())?;
    Ok(webview.resources_table().add(Recording(Mutex::new(pages))))
}

async fn access<T: Send + 'static>(
    webview: Webview,
    rid: u32,
    op: impl FnOnce(&mut Pages) -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    let recording: Arc<Recording> = webview
        .resources_table()
        .get(rid)
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut pages = recording
            .0
            .lock()
            .map_err(|_| "Scope storage unavailable")?;
        op(&mut pages).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn scope_pages_append(webview: Webview, request: Request<'_>) -> Result<usize, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected a binary Scope page".into());
    };
    if data.len() <= 4 || data.len() > 4 + PAGE {
        return Err("Invalid Scope page size".into());
    }
    let rid = u32::from_le_bytes(data[..4].try_into().unwrap());
    let bytes = data[4..].to_owned();
    access(webview, rid, move |pages| pages.append(&bytes)).await
}

#[tauri::command]
pub async fn scope_pages_read(webview: Webview, rid: u32, key: usize) -> Result<Response, String> {
    access(webview, rid, move |pages| pages.read(key))
        .await
        .map(Response::new)
}

#[tauri::command]
pub fn scope_pages_close(webview: Webview, rid: u32) -> Result<(), String> {
    webview
        .resources_table()
        .take::<Recording>(rid)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[test]
fn scope_pages_roundtrip_and_append_after_export() {
    let mut pages = Pages::new().unwrap();
    assert!(pages.append(&[]).is_err());
    assert!(pages.append(&vec![0; PAGE + 1]).is_err());
    let a = pages.append(&[1, 2, 3]).unwrap();
    let b = pages.append(&vec![0xa5; PAGE]).unwrap();
    assert_eq!(pages.read(a).unwrap(), [1, 2, 3]);
    let c = pages.append(&[4, 5]).unwrap();
    assert_eq!(pages.read(b).unwrap(), vec![0xa5; PAGE]);
    assert_eq!(pages.read(c).unwrap(), [4, 5]);
    assert!(pages.read(c + 1).is_err());
}
