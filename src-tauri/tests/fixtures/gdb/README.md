# RV32 GNU GDB session

`gnu.rsp` is based on the ASCII wire traffic from GNU GDB 15.0.50.20240129
(Andes f92d73bf) over loopback TCP. Each line begins with the client's
direction, `w` for write or `r` for read. The bytes after the space include
ACKs and checksums. GDB command annotations and polling timeouts are omitted.
The initial stop reply includes the active thread ID for thread-aware clients.

The Rust tests use the production session loop with a deterministic RV32
device double. The initial running thread is 0x30. A step advances its PC
by four bytes, either via a native step or a temporary software breakpoint
at 0x10104. A normal continue reports running, then the next status poll stops on
thread 0x20. No USB device, RTOS runtime or WebView is involved.

The default Cargo suite replays the transcript offline. CI also runs a real
client using `gdb-multiarch`. To capture another session from the repository
root, optionally set `RISCV_GDB` to a RISC-V capable GNU GDB executable.

```sh
mkdir -p build
RSP_LOG="$PWD/build/gdb.log" cargo test --manifest-path src-tauri/Cargo.toml \
  --locked --lib gdb_server::replay::live_gnu_gdb -- --ignored --exact --nocapture
sed -n -e '/^[wr] /{s/^r <Timeout: 0 seconds>/r /;p;}' build/gdb.log > build/gnu.rsp
diff -u src-tauri/tests/fixtures/gdb/gnu.rsp build/gnu.rsp
```

Review all packet changes before replacing the fixture. Negotiation can vary
between GDB releases. The live test checks behavior independently of that order.
