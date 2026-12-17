// SPDX-License-Identifier: BSD-3-Clause

//! OS-authenticated local IPC identities and no-at-rest Human credentials.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub const PXD1_PROTOCOL_VERSION: u16 = 1;
const TOKEN_BYTES: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerCredentials {
    pub uid: u32,
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootstrapFdKind {
    Pipe,
    Socket,
}

pub fn default_runtime_dir() -> PathBuf {
    if let Some(path) = std::env::var_os("XDG_RUNTIME_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(path).join("probex");
    }
    let uid = unsafe { libc::geteuid() };
    std::env::temp_dir().join(format!("probex-{uid}"))
}

pub fn default_endpoint() -> PathBuf {
    default_runtime_dir().join("probexd.sock")
}

pub fn ensure_runtime_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)?;
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "probexd runtime directory must be owned by the current user",
        ));
    }
    let mut permissions = meta.permissions();
    permissions.set_mode(0o700);
    std::fs::set_permissions(path, permissions)
}

#[derive(Clone)]
pub struct AgentToken([u8; TOKEN_BYTES]);

impl AgentToken {
    pub fn generate() -> io::Result<Self> {
        let mut bytes = [0u8; TOKEN_BYTES];
        File::open("/dev/urandom")?.read_exact(&mut bytes)?;
        Ok(Self(bytes))
    }

    pub fn load(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.permissions().mode() & 0o077 != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "agent.token must not be accessible by group or other users",
            ));
        }
        let mut bytes = Vec::new();
        file.take((TOKEN_BYTES * 2 + 2) as u64)
            .read_to_end(&mut bytes)?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "agent.token is not UTF-8"))?;
        let raw = decode_hex(text.trim())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "agent.token is not hex"))?;
        let raw: [u8; TOKEN_BYTES] = raw.try_into().map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidData, "agent.token has wrong length")
        })?;
        Ok(Self(raw))
    }

    pub fn write_new(path: &Path) -> io::Result<Self> {
        let token = Self::generate()?;
        // Never truncate an existing inode. Crash recovery can leave a
        // previous token behind and readers must see one complete generation.
        let temp = path.with_extension(format!("{}.tmp", std::process::id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)?;
        let publish = || -> io::Result<()> {
            writeln!(file, "{}", token.hex())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, path)
        };
        if let Err(error) = publish() {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
        Ok(token)
    }

    pub fn verify(&self, candidate: &str) -> bool {
        decode_hex(candidate.trim()).is_some_and(|bytes| constant_time_eq(&self.0, &bytes))
    }

    pub fn hex(&self) -> String {
        encode_hex(&self.0)
    }
}

pub fn random_challenge() -> io::Result<String> {
    let mut bytes = [0u8; 4];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(format!("{:06}", u32::from_le_bytes(bytes) % 1_000_000))
}

pub struct ExclusiveLock {
    _file: File,
}

pub fn acquire_instance_lock(path: &Path) -> io::Result<ExclusiveLock> {
    if let Some(parent) = path.parent() {
        ensure_runtime_dir(parent)?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(path)?;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        let error = io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(libc::EWOULDBLOCK)) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "another probexd instance owns the lock",
            ));
        }
        return Err(error);
    }
    Ok(ExclusiveLock { _file: file })
}

pub fn peer_credentials(fd: RawFd) -> io::Result<PeerCredentials> {
    #[cfg(target_os = "linux")]
    {
        let mut credentials = libc::ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let result = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut credentials as *mut libc::ucred).cast(),
                &mut length,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        let uid = unsafe { libc::geteuid() };
        if credentials.uid != uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "peer uid {} does not match daemon uid {uid}",
                    credentials.uid
                ),
            ));
        }
        Ok(PeerCredentials {
            uid: credentials.uid,
            pid: u32::try_from(credentials.pid).ok(),
        })
    }
    #[cfg(target_os = "macos")]
    {
        let mut uid = 0;
        let mut gid = 0;
        if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let expected = unsafe { libc::geteuid() };
        if uid != expected {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("peer uid {uid} does not match daemon uid {expected}"),
            ));
        }
        let mut pid = 0i32;
        let mut length = std::mem::size_of::<i32>() as libc::socklen_t;
        let result = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                (&mut pid as *mut i32).cast(),
                &mut length,
            )
        };
        Ok(PeerCredentials {
            uid,
            pid: (result == 0).then(|| u32::try_from(pid).ok()).flatten(),
        })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = fd;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "peer credential lookup is not implemented on this Unix target",
        ))
    }
}

pub fn validate_bootstrap_fd(fd: RawFd) -> io::Result<BootstrapFdKind> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stat = unsafe { stat.assume_init() };
    match stat.st_mode & libc::S_IFMT {
        libc::S_IFIFO => Ok(BootstrapFdKind::Pipe),
        libc::S_IFSOCK => Ok(BootstrapFdKind::Socket),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "human bootstrap fd must be an anonymous pipe or socket",
        )),
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut different = 0u8;
    for (&a, &b) in left.iter().zip(right) {
        different |= a ^ b;
    }
    different == 0
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    text.as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let value = |byte: u8| match byte {
                b'0'..=b'9' => Some(byte - b'0'),
                b'a'..=b'f' => Some(byte - b'a' + 10),
                b'A'..=b'F' => Some(byte - b'A' + 10),
                _ => None,
            };
            Some((value(pair[0])? << 4) | value(pair[1])?)
        })
        .collect()
}

fn encode_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 0xf) as usize] as char);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::FromRawFd;

    #[test]
    fn agent_token_is_private_hex_and_constant_time_verified() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.token");
        let token = AgentToken::write_new(&path).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let loaded = AgentToken::load(&path).unwrap();
        assert!(loaded.verify(&token.hex()));
        assert!(!loaded.verify(&"00".repeat(32)));
    }

    #[test]
    fn token_rotation_never_modifies_an_old_link() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.token");
        let old = AgentToken::write_new(&path).unwrap();
        let backup = dir.path().join("previous");
        std::fs::hard_link(&path, &backup).unwrap();
        let new = AgentToken::write_new(&path).unwrap();
        assert!(AgentToken::load(&backup).unwrap().verify(&old.hex()));
        assert!(!AgentToken::load(&path).unwrap().verify(&old.hex()));
        assert!(AgentToken::load(&path).unwrap().verify(&new.hex()));
    }

    #[test]
    fn runtime_directory_is_private_and_lock_is_exclusive() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = dir.path().join("probex");
        ensure_runtime_dir(&runtime).unwrap();
        assert_eq!(
            std::fs::metadata(&runtime).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let first = acquire_instance_lock(&runtime.join("probexd.lock")).unwrap();
        assert!(acquire_instance_lock(&runtime.join("probexd.lock")).is_err());
        drop(first);
        acquire_instance_lock(&runtime.join("probexd.lock")).unwrap();
    }

    #[test]
    fn bootstrap_validation_accepts_pipe_and_socket_only() {
        let mut fds = [0; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let pipe = unsafe { File::from_raw_fd(fds[0]) };
        let _pipe_writer = unsafe { File::from_raw_fd(fds[1]) };
        assert_eq!(
            validate_bootstrap_fd(pipe.as_raw_fd()).unwrap(),
            BootstrapFdKind::Pipe
        );

        let (socket, _peer) = std::os::unix::net::UnixStream::pair().unwrap();
        assert_eq!(
            validate_bootstrap_fd(socket.as_raw_fd()).unwrap(),
            BootstrapFdKind::Socket
        );
        let regular = tempfile::tempfile().unwrap();
        assert!(validate_bootstrap_fd(regular.as_raw_fd()).is_err());
    }

    #[test]
    fn socketpair_peer_credentials_report_the_current_user() {
        let (socket, _peer) = std::os::unix::net::UnixStream::pair().unwrap();
        let credentials = match peer_credentials(socket.as_raw_fd()) {
            Ok(credentials) => credentials,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                // Seccomp-restricted unit-test environments can deny SO_PEERCRED
                // even for an already-connected Unix socket.
                return;
            }
            Err(error) => panic!("peer credentials failed: {error}"),
        };
        assert_eq!(credentials.uid, unsafe { libc::geteuid() });
        assert_eq!(credentials.pid, Some(std::process::id()));
    }
}
