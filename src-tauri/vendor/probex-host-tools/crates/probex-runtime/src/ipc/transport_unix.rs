// SPDX-License-Identifier: BSD-3-Clause

//! Unix-domain `probexd` listener and PXD1 connection loop.

use super::auth::{ensure_runtime_dir, peer_credentials, PeerCredentials};
pub use super::connection::ConnectionContext;
use super::connection::{serve_authenticated_stream, DaemonIo};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::time::Duration;

pub fn bind_listener(endpoint: &Path) -> io::Result<UnixListener> {
    // A custom --endpoint must never chmod a shared directory such as /tmp.
    if let Some(parent) = endpoint
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && !p.exists())
    {
        ensure_runtime_dir(parent)?;
    }
    if let Ok(meta) = std::fs::symlink_metadata(endpoint) {
        if !meta.file_type().is_socket() || meta.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "Refusing to replace a non-socket or another user's endpoint",
            ));
        }
        match UnixStream::connect(endpoint) {
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "another probexd is already listening on the endpoint",
                ))
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::NotFound
                        | io::ErrorKind::ConnectionReset
                ) =>
            {
                std::fs::remove_file(endpoint)?;
            }
            Err(error) => return Err(error),
        }
    }
    let listener = UnixListener::bind(endpoint)?;
    std::fs::set_permissions(endpoint, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

pub fn wait_for_connection(listener: &UnixListener, timeout: Duration) -> io::Result<bool> {
    wait_for_read(listener.as_raw_fd(), timeout)
}

pub fn serve_connection(mut stream: UnixStream, context: ConnectionContext) -> io::Result<()> {
    // BSD sockets can inherit O_NONBLOCK from the accepting listener.
    stream.set_nonblocking(false)?;
    // Bound incomplete handshakes, partial frames and blocked writers. The
    // normal idle wait uses poll and is independent of these I/O deadlines.
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let credentials = peer_credentials(stream.as_raw_fd())?;
    serve_authenticated_connection(&mut stream, credentials, context)
}

struct CloneableFile(File);

impl Clone for CloneableFile {
    fn clone(&self) -> Self {
        Self(self.0.try_clone().expect("clone File"))
    }
}

impl Read for CloneableFile {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0.read(buffer)
    }
}

impl Write for CloneableFile {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.0.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl AsRawFd for CloneableFile {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.0.as_raw_fd()
    }
}

impl DaemonIo for CloneableFile {
    fn wait_readable(&self, timeout: Duration) -> io::Result<bool> {
        wait_for_read(self.as_raw_fd(), timeout)
    }
}

struct CloneableUnixStream(UnixStream);

impl Clone for CloneableUnixStream {
    fn clone(&self) -> Self {
        Self(self.0.try_clone().expect("clone UnixStream"))
    }
}

impl Read for CloneableUnixStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.0.read(buffer)
    }
}

impl Write for CloneableUnixStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.0.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl AsRawFd for CloneableUnixStream {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.0.as_raw_fd()
    }
}

impl DaemonIo for CloneableUnixStream {
    fn wait_readable(&self, timeout: Duration) -> io::Result<bool> {
        wait_for_read(self.as_raw_fd(), timeout)
    }
}

pub(crate) fn serve_authenticated_connection(
    stream: &mut UnixStream,
    credentials: PeerCredentials,
    context: ConnectionContext,
) -> io::Result<()> {
    serve_authenticated_stream(
        CloneableUnixStream(stream.try_clone()?),
        credentials,
        context,
    )
}

pub fn serve_bootstrap_file(file: File, context: ConnectionContext) -> io::Result<()> {
    let credentials = peer_credentials(file.as_raw_fd()).unwrap_or(PeerCredentials {
        uid: unsafe { libc::geteuid() },
        pid: None,
    });
    serve_authenticated_stream(CloneableFile(file), credentials, context)
}

fn wait_for_read(fd: std::os::fd::RawFd, timeout: Duration) -> io::Result<bool> {
    let mut descriptor = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    loop {
        let result = unsafe { libc::poll(&mut descriptor, 1, timeout_ms) };
        if result > 0 {
            return Ok(descriptor.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0);
        }
        if result == 0 {
            return Ok(false);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_socket_preserves_parent_mode_and_non_socket_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("lab.sock");
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o750)).unwrap();
        std::fs::write(&path, b"keep").unwrap();
        assert!(bind_listener(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"keep");
        assert_eq!(std::fs::metadata(dir.path()).unwrap().mode() & 0o777, 0o750);
    }
}
