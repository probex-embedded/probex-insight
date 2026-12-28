// SPDX-License-Identifier: BSD-3-Clause
// Manual selections use process-local handles. DWARF lookups verify the active source name.
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};
use tauri::{ipc::Response, State};

#[derive(Default, Clone)]
pub struct Files(Arc<Mutex<FileRegistry>>);

#[derive(Default)]
struct FileRegistry {
    entries: Vec<(PathBuf, bool)>,
    ids: HashMap<(PathBuf, bool), usize>,
}

impl FileRegistry {
    fn register(&mut self, path: PathBuf, elf: bool) -> usize {
        let record = (path, elf);
        *self.ids.entry(record).or_insert_with_key(|key| {
            let id = self.entries.len();
            self.entries.push(key.clone());
            id
        })
    }
}

#[derive(Serialize)]
pub struct Selection {
    id: usize,
    path: String,
    stamp: String,
}
fn stamp(path: &Path) -> Option<String> {
    let m = fs::symlink_metadata(path).ok()?;
    if !m.is_file() {
        return None;
    }
    Some(format!(
        "{}-{}",
        m.len(),
        m.modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos()
    ))
}

fn collect(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let mut pending = vec![dir.to_owned()];
    while let Some(dir) = pending.pop() {
        for item in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
            let Ok(ty) = item.file_type() else { continue };
            if ty.is_dir()
                && !matches!(
                    item.file_name().to_string_lossy().as_ref(),
                    ".git"
                        | "node_modules"
                        | "target"
                        | "__pycache__"
                        | ".vscode"
                        | ".idea"
                        | "dist"
                        | "out"
                )
            {
                pending.push(item.path());
            } else if ty.is_file() {
                out.push(item.path());
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn workspace_source_directory() -> Option<String> {
    let dir = rfd::AsyncFileDialog::new().pick_folder().await?;
    Some(dir.path().to_string_lossy().replace('\\', "/"))
}

impl Files {
    pub(crate) fn resolve_source(
        &self,
        original: &str,
        path: &str,
        elf_file: Option<usize>,
    ) -> Result<Selection, String> {
        let candidate = Path::new(path);
        if candidate.file_name().is_none()
            || candidate.file_name() != Path::new(original).file_name()
            || path.contains('\\')
            || path.starts_with("//")
            || path.contains("://")
        {
            return Err("源码路径与行号表不匹配".into());
        }
        if candidate.is_absolute() {
            return self.dwarf_source(path);
        }
        // Resolve relative compilation paths against the selected ELF, never the app cwd.
        let root = self.elf_directory(elf_file)?;
        self.dwarf_source(&root.join(candidate).to_string_lossy())
    }

    fn elf_directory(&self, id: Option<usize>) -> Result<PathBuf, String> {
        let list = self.0.lock().map_err(|_| "文件列表不可用")?;
        id.and_then(|id| list.entries.get(id))
            .filter(|(_, elf)| *elf)
            .and_then(|(file, _)| file.parent())
            .map(Path::to_owned)
            .ok_or_else(|| "缺少 ELF 目录".into())
    }

    // Probe exact directory suffixes only. No recursive filesystem scans.
    pub(crate) fn relocated_source(
        &self,
        original: &str,
        id: usize,
        peers: &[String],
    ) -> Result<Selection, String> {
        let root = self.elf_directory(Some(id))?;
        let parts: Vec<_> = original
            .rsplit('/')
            .take(12)
            .take_while(|p| !p.is_empty() && !p.contains(':') && *p != "." && *p != "..")
            .collect();
        for length in (2..=parts.len()).rev() {
            let suffix: PathBuf = parts[..length].iter().rev().collect();
            let mut matches = std::collections::BTreeSet::new();
            for dir in root.ancestors().take(5) {
                if dir.parent().is_none() {
                    break;
                }
                if let Ok(file) = dir.join(&suffix).canonicalize() {
                    if file.starts_with(dir) && file.is_file() {
                        matches.insert(file);
                    }
                }
                if dir.join(".git").exists() || dir.join("CMakeLists.txt").is_file() {
                    break;
                }
            }
            if matches.is_empty() {
                continue;
            }
            if matches.len() > 1
                || peers
                    .iter()
                    .any(|p| p != original && Path::new(p).ends_with(&suffix))
            {
                return Err("多个源码路径匹配，请定位源码目录".into());
            }
            return self.dwarf_source(&matches.first().unwrap().to_string_lossy());
        }
        Err("原路径已失效，未在 ELF 附近找到匹配源码".into())
    }

    pub(crate) fn dwarf_source(&self, raw: &str) -> Result<Selection, String> {
        let path = Path::new(raw);
        if !path.is_absolute() || raw.starts_with("//") || raw.contains("://") {
            return Err("源码路径需要映射".into());
        }
        let file = path.canonicalize().map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => "源码文件不存在".to_owned(),
            std::io::ErrorKind::PermissionDenied => "没有源码读取权限".to_owned(),
            _ => e.to_string(),
        })?;
        let extension = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if !matches!(
            extension.to_ascii_lowercase().as_str(),
            "c" | "cc" | "cpp" | "cxx" | "h" | "hh" | "hpp" | "hxx" | "s" | "asm" | "rs"
        ) || file
            .components()
            .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
            || !file.metadata().is_ok_and(|m| m.is_file())
        {
            return Err("不支持自动加载该源码".into());
        }
        let mut selected = self.register(vec![file], None, false, vec![])?;
        let mut selection = selected.pop().ok_or("未找到源码")?;
        selection.path = raw.to_owned();
        Ok(selection)
    }

    pub fn register(
        &self,
        paths: Vec<PathBuf>,
        folder: Option<PathBuf>,
        elf: bool,
        preferred: Vec<String>,
    ) -> Result<Vec<Selection>, String> {
        let mut paths = paths;
        if let Some(root) = &folder {
            collect(root, &mut paths)?;
        }
        if !elf {
            let names: std::collections::HashSet<_> = preferred.into_iter().collect();
            paths.retain(|p| {
                let name = p.file_name().unwrap_or_default().to_string_lossy();
                matches!(name.as_ref(), "Makefile" | "CMakeLists.txt")
                    || matches!(
                        p.extension()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .to_ascii_lowercase()
                            .as_str(),
                        "c" | "cc"
                            | "cpp"
                            | "cxx"
                            | "h"
                            | "hh"
                            | "hpp"
                            | "hxx"
                            | "s"
                            | "asm"
                            | "ld"
                            | "lds"
                            | "icf"
                            | "rs"
                            | "py"
                            | "txt"
                            | "md"
                            | "cmake"
                            | "mk"
                            | "json"
                            | "yaml"
                            | "yml"
                            | "cfg"
                            | "ini"
                            | "toml"
                            | "sh"
                    )
            });
            paths.sort_by_key(|p| {
                !names.contains(p.file_name().unwrap_or_default().to_string_lossy().as_ref())
            });
        }
        let mut selected = vec![];
        for file in paths {
            let relative = folder
                .as_ref()
                .and_then(|r| r.parent())
                .and_then(|r| file.strip_prefix(r).ok())
                .unwrap_or_else(|| Path::new(file.file_name().unwrap_or_default()));
            let path = relative.to_string_lossy().replace('\\', "/");
            let file = file.canonicalize().map_err(|e| e.to_string())?;
            let stamp = stamp(&file).ok_or("无法读取所选文件")?;
            let mut files = self.0.lock().map_err(|_| "文件列表不可用")?;
            let id = files.register(file, elf);
            selected.push(Selection { id, path, stamp });
        }
        if selected.is_empty() {
            return Err("未找到支持的文件".into());
        }
        Ok(selected)
    }
}

#[tauri::command]
pub async fn workspace_pick(
    kind: String,
    preferred: Vec<String>,
    files: State<'_, Files>,
) -> Result<Vec<Selection>, String> {
    let picker = rfd::AsyncFileDialog::new();
    let mut paths = vec![];
    let mut folder = None;
    match kind.as_str() {
        "elf" => {
            if let Some(f) = picker
                .add_filter("ELF", &["elf", "axf", "out"])
                .pick_file()
                .await
            {
                paths.push(f.path().to_owned())
            }
        }
        "sources" => {
            if let Some(v) = picker.pick_files().await {
                paths.extend(v.iter().map(|f| f.path().to_owned()))
            }
        }
        "folder" => {
            if let Some(f) = picker.pick_folder().await {
                folder = Some(f.path().to_owned())
            }
        }
        _ => return Err("未知文件类型".into()),
    }
    if paths.is_empty() && folder.is_none() {
        return Ok(vec![]);
    }
    let registry = files.inner().clone();
    tokio::task::spawn_blocking(move || registry.register(paths, folder, kind == "elf", preferred))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn workspace_stamps(
    ids: Vec<usize>,
    files: State<'_, Files>,
) -> Result<HashMap<usize, Option<String>>, String> {
    let paths: Vec<_> = {
        let list = files.0.lock().map_err(|_| "文件列表不可用")?;
        ids.into_iter()
            .filter_map(|id| list.entries.get(id).map(|f| (id, f.0.clone())))
            .collect()
    };
    tokio::task::spawn_blocking(move || paths.into_iter().map(|(id, p)| (id, stamp(&p))).collect())
        .await
        .map_err(|e| e.to_string())
}

fn stable_read(path: &Path, version: &str) -> Result<Vec<u8>, String> {
    let check = || {
        if stamp(path).as_deref() == Some(version) {
            Ok(())
        } else {
            Err("文件正在更新")
        }
    };
    check()?;
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    check()?;
    Ok(bytes)
}

#[tauri::command]
pub async fn workspace_read(
    id: usize,
    version: String,
    files: State<'_, Files>,
) -> Result<Response, String> {
    let (file, _) = files
        .0
        .lock()
        .map_err(|_| "文件列表不可用")?
        .entries
        .get(id)
        .cloned()
        .ok_or("文件未授权")?;
    tokio::task::spawn_blocking(move || stable_read(&file, &version).map(Response::new))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dwarf_source_registers_only_local_source_files() {
        let files = Files::default();
        let dir = std::env::temp_dir().join(format!("probex-source-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("main.c");
        let other = dir.join("config.json");
        fs::write(&source, vec![b' '; 512 * 1024 + 1]).unwrap();
        fs::write(&other, "{}").unwrap();
        let selected = files.dwarf_source(source.to_str().unwrap()).unwrap();
        assert_eq!(selected.path, source.to_str().unwrap());
        assert!(files.dwarf_source("main.c").is_err());
        assert!(files.dwarf_source(other.to_str().unwrap()).is_err());
        assert!(files.dwarf_source("//host/share/main.c").is_err());
        assert_eq!(files.0.lock().unwrap().entries.len(), 1);
        let elf = dir.join("demo.elf");
        fs::write(&elf, "fixture").unwrap();
        let id = files
            .register(vec![elf.clone()], None, true, vec![])
            .unwrap()[0]
            .id;
        let relative = files.resolve_source("main.c", "main.c", Some(id)).unwrap();
        assert_eq!(selected.id, relative.id);
        assert!(files.resolve_source("other.c", "main.c", Some(id)).is_err());
        assert!(files.resolve_source("main.c", "main.c", None).is_err());
        let moved = dir.join("src");
        fs::create_dir(&moved).unwrap();
        fs::write(moved.join("main.c"), "int main() {}").unwrap();
        let original = "D:/old/project/src/main.c";
        let relocated = files.relocated_source(original, id, &[]).unwrap();
        assert_eq!(
            Path::new(&relocated.path).canonicalize().unwrap(),
            moved.join("main.c").canonicalize().unwrap()
        );
        assert!(files
            .relocated_source(original, id, &["/other/src/main.c".into()])
            .err()
            .unwrap()
            .contains("多个"));
        assert!(files
            .relocated_source("old/unrelated/main.c", id, &[])
            .is_err());
        fs::remove_file(moved.join("main.c")).unwrap();
        fs::remove_dir(moved).unwrap();
        fs::remove_file(elf).unwrap();
        fs::remove_file(source).unwrap();
        fs::remove_file(other).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn large_source_sets_keep_stable_handles_distinct_from_elf_handles() {
        let mut files = FileRegistry::default();
        for id in 0..10_001 {
            assert_eq!(files.register(format!("{id}.c").into(), false), id);
        }
        assert_eq!(files.register("300.c".into(), false), 300);
        assert_ne!(files.register("300.c".into(), true), 300);
    }

    #[test]
    fn file_changed_during_read_is_not_committed() {
        let path =
            std::env::temp_dir().join(format!("probex-test-{}-workspace", std::process::id()));
        let mut file = fs::File::create_new(&path).unwrap();
        use std::io::Write;
        file.write_all(b"first").unwrap();
        let stamp = stamp(&path).unwrap();
        assert_eq!(stable_read(&path, &stamp).unwrap(), b"first");
        file.write_all(b"-second").unwrap();
        drop(file);
        assert!(stable_read(&path, &stamp).is_err());
        fs::remove_file(path).unwrap();
    }
}
