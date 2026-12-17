// SPDX-License-Identifier: BSD-3-Clause
/**
 * ProbeX USB V2.0 Frozen Wire Protocol Codec (PROBER_PROTOCOL_MAJOR = 2, MINOR = 0)
 *
 * Implements:
 * - USB WinUSB Tunnel constants (VID 0x34B7, PID 0x8003, Interface 0, EP OUT 0x02 / IN 0x81)
 * - Common 8-byte Little-Endian frame header (max 8,188 B total / 8,180 B body)
 * - Control Tunnel (0x00), RISC-V Debug Tunnel (0x01 v1.31), Arm CoreSight Tunnel (0x03 v1.1),
 *   and WCH Direct Tunnel (0x04 v1.0)
 * - 128-bit freq_bitmap decoder (100 kHz..900 kHz + 1..100 MHz)
 * - Ready-to-run Node.js USB-to-WS forwarder, Tauri v2 nusb Rust backend, and C header templates
 */

export * from './protocol/frame';
export * from './protocol/control';
export * from './protocol/arm';
export * from './protocol/riscv';
export * from './protocol/templates';
