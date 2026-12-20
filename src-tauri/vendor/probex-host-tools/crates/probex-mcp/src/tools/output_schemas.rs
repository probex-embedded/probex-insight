// SPDX-License-Identifier: BSD-3-Clause

//! Compact `outputSchema` declarations for all registered `probex-mcp` tools.

use serde_json::{json, Value};

pub fn output_schema(name: &str) -> Option<Value> {
    if let Some(schema) = super::semantic::output_schema(name) {
        return Some(schema);
    }
    match name {
        "probex_probe_discover" => Some(json!({
            "type": "object",
            "properties": {
                "probes": { "type": "array" },
                "probe": { "type": ["string", "object", "null"] },
                "capabilities": { "type": "object" },
                "max_wire_payload": { "type": "integer" },
                "firmware": { "type": ["object", "null"] },
                "transport": { "type": ["object", "null"] },
                "electrical_capabilities": { "type": ["object", "null"] },
                "electrical": { "type": ["object", "null"] },
                "usb_diagnostics": { "type": ["object", "null"] },
                "query_errors": { "type": "array" },
                "status": { "type": ["object", "null"] }
            }
        })),
        "probex_probe_power_set" => Some(json!({
            "type": "object",
            "required": ["probe", "requested_mv", "result"],
            "properties": {
                "probe": { "type": "string" },
                "requested_mv": { "type": "integer" },
                "result": { "type": "object" }
            }
        })),
        "probex_probe_bootloader" => Some(json!({
            "type": "object",
            "required": ["probe", "rebooting_to"],
            "properties": {
                "probe": { "type": "string" },
                "rebooting_to": { "type": "string", "enum": ["rom_isp", "uf2"] }
            }
        })),
        "probex_session_open" => Some(json!({
            "type": "object",
            "required": ["opened"],
            "properties": {
                "opened": {
                    "type": "object",
                    "required": ["session_id", "arch"],
                    "properties": {
                        "session_id": { "type": "integer" },
                        "arch": { "type": "string" },
                        "probe": { "type": "string" },
                        "transport": { "type": "string" },
                        "clock_hz": { "type": "integer" },
                        "wch": {"type":"object", "properties":{
                            "chip_id":{"type":["integer","null"]}, "target":{"type":["string","null"]},
                            "requested_hz":{"type":"integer"}, "recommended_hz":{"type":"integer"},
                            "sdi_handoff_hz":{"type":["integer","null"]}
                        }},
                        "default_hart": { "type": "integer" },
                        "harts": { "type": "array" },
                        "ap": { "type": "integer" },
                        "arm_ap": { "type": ["integer", "null"] },
                        "arm_dpidr": { "type": ["string", "null"] },
                        "arm_jtag_idcode": { "type": ["string", "null"] },
                        "board": { "type": ["string", "null"] },
                        "lease": { "type": "string" },
                        "rtt_control_addr": { "type": ["string", "null"] }
                    }
                },
                "interface": { "type": ["object", "null"] },
                "debug_module": { "type": ["object", "null"] },
                "swd_ack": { "type": "integer" },
                "dpidr": { "type": "string" },
                "idcode": { "type": "string" },
                "bypass_ir_bits": { "type": "integer" },
                "power_up": { "type": ["object", "null"] },
                "jtag_tunnel": { "type": "object" },
                "toolset_unlocked": { "type": "string" }
            }
        })),
        "probex_session_manage" => Some(json!({
            "type": "object",
            "properties": {
                "session_id": { "type": "integer" },
                "active_session_id": { "type": ["integer", "null"] },
                "closed_session_id": { "type": "integer" },
                "sessions": { "type": "array" },
                "session": { "type": "object" },
                "status": { "type": "object" },
                "recent_events": { "type": "array" },
                "arm_core": { "type": "object" },
                "transport_status": { "type": "object" },
                "interface": { "type": ["object", "null"] },
                "raw_capability_mask_hex": { "type": ["string", "null"] },
                "arm_dap_batch": { "type": ["object", "null"] },
                "target_description": { "type": "object" },
                "reset": { "type": "boolean" },
                "selected_hart": { "type": "integer" },
                "attached": { "type": "boolean" },
                "frames": { "type": "object" },
                "usb_diagnostics": { "type": ["object", "null"] },
                "released": { "type": "boolean" },
                "toolset": { "type": "string", "enum": ["debug", "core", "full"] },
                "changed": { "type": "boolean" },
                "tool_count": { "type": "integer" }
            }
        })),
        "probex_core_control" => Some(json!({
            "type": "object",
            "required": ["session_id", "arch", "result"],
            "properties": {
                "session_id": { "type": "integer" },
                "arch": { "type": "string" },
                "result": { "type": "object" }
            }
        })),
        "probex_register_dump" => Some(json!({
            "type": "object",
            "required": ["session_id", "arch", "registers"],
            "properties": {
                "session_id": { "type": "integer" },
                "arch": { "type": "string" },
                "cleanup_status": { "type": ["string", "null"] },
                "registers": { "type": "object" }
            }
        })),
        "probex_register_batch" => Some(json!({
            "type": "object",
            "required": ["session_id", "mode", "items"],
            "properties": {
                "session_id": { "type": "integer" },
                "mode": { "type": "string" },
                "execution": { "type": "string" },
                "opcode": { "type": "string" },
                "execution_packets": { "type": "integer" },
                "completed": { "type": "integer" },
                "xlen_bytes": { "type": "integer" },
                "cleanup_status": { "type": ["string", "null"] },
                "written": { "type": "integer" },
                "reads": { "type": "object" },
                "items": { "type": "array" },
                "failure": { "type": ["object", "null"] }
            }
        })),
        "probex_memory_read" => Some(json!({
            "type": "object",
            "required": ["session_id"],
            "properties": {
                "session_id": { "type": "integer" },
                "address": { "type": "string" },
                "length": { "type": "integer" },
                "format": { "type": "string" },
                "data": {},
                "words": { "type": "array" },
                "items": { "type": "array" },
                "bytes_written": { "type": "integer" },
                "output_file": { "type": ["string", "null"] },
                "exact_receipt": { "type": ["object", "null"] }
            }
        })),
        "probex_memory_write" => Some(json!({
            "type": "object",
            "required": ["session_id", "address", "written_bytes"],
            "properties": {
                "session_id": { "type": "integer" },
                "address": { "type": "string" },
                "written_bytes": { "type": "integer" },
                "path": { "type": "string" },
                "exact_receipt": { "type": ["object", "null"] }
            }
        })),
        "probex_breakpoints" => Some(json!({
            "type": "object",
            "properties": {
                "session_id": { "type": "integer" },
                "breakpoints": { "type": "array" },
                "watchpoints": { "type": "array" },
                "watchpoint_capabilities": { "type": "object" },
                "set": { "type": "boolean" },
                "cleared": { "type": "boolean" },
                "id": { "type": ["integer", "null"] },
                "point_id": { "type": ["integer", "null"] },
                "slot": { "type": "integer" },
                "kind": { "type": "string" },
                "options": { "type": "object" },
                "token": { "type": ["integer", "null"] },
                "address": { "type": "string" },
                "enabled": { "type": "boolean" },
                "added": { "type": "integer" },
                "removed": { "type": "integer" },
                "flash_recovery": { "type": "object" },
                "execution_isolation": { "type": "object" },
                "fpb_slots": { "type": "integer" },
                "fpb_revision": { "type": "integer" },
                "dwt_gated": { "type": "boolean" },
                "dwt_slots": { "type": ["integer", "null"] },
                "ap": { "type": "integer" },
                "status": { "type": "string" },
                "cleanup": { "type": "string" },
                "command_attempted": { "type": "boolean" },
                "command_accepted": { "type": "boolean" },
                "stop_id": { "type": ["integer", "null"] },
                "cpuid": { "type": ["string", "null"] },
                "pc": { "type": ["string", "null"] },
                "halted": { "type": "boolean" },
                "sleeping": { "type": "boolean" },
                "lockup": { "type": "boolean" },
                "debug_enabled": { "type": "boolean" },
                "reset_sticky": { "type": "boolean" },
                "retire_sticky": { "type": "boolean" },
                "dhcsr": { "type": "string" },
                "dfsr": { "type": "string" }
            }
        })),
        "probex_flash" => Some(json!({
            "type": "object",
            "properties": {
                "address": { "type": "string" },
                "base_addr": { "type": "string" },
                "length": { "type": "integer" },
                "hexdump": { "type": "string" },
                "crc32s": { "type": ["array", "null"] },
                "blank": { "type": "boolean" },
                "geometry": { "type": "object" },
                "sfdp": { "type": "object" },
                "configured": { "type": "boolean" },
                "programmed": { "type": "boolean" },
                "programmed_bytes": { "type": "integer" },
                "verify": { "type": "boolean" },
                "verify_report": { "type": ["object", "null"] },
                "verified": { "type": "boolean" },
                "timings": { "type": ["object", "null"] },
                "transaction": { "type": "string" },
                "device": { "type": "string" },
                "image": { "type": "string" },
                "rtt_control_addr": { "type": ["string", "null"] },
                "captured_rtt": { "type": ["string", "null"] },
                "reset_and_run": { "type": "boolean" },
                "erased": { "type": "boolean" },
                "chip_erased": { "type": "boolean" },
                "bytes_written": { "type": "integer" },
                "output_file": { "type": ["string", "null"] }
            }
        })),
        "probex_rtt" => Some(json!({
            "type": "object",
            "properties": {
                "session_id": { "type": "integer" },
                "arch": { "type": "string" },
                "control_addr": { "type": ["string", "null"] },
                "channels": { "type": ["object", "null"] },
                "control_block": { "type": "object" },
                "channel": { "type": "integer" },
                "bytes": { "type": "integer" },
                "confirmed_bytes": { "type": "integer" },
                "offered_bytes": { "type": "integer" },
                "accepted_bytes": { "type": "integer" },
                "peer_offset": { "type": "integer" },
                "next_host_offset": { "type": "integer" },
                "bytes_written": { "type": "integer" },
                "output_file": { "type": ["string", "null"] },
                "text": { "type": "string" },
                "data_hex": { "type": "string" },
                "data_base64": { "type": "string" },
                "matched": { "type": "boolean" },
                "pattern": { "type": "string" }
            }
        })),
        "probex_periodic_dump" => Some(json!({
            "type": "object",
            "required": ["session_id", "arch", "captured_sets", "achieved_hz", "samples"],
            "properties": {
                "session_id": { "type": "integer" },
                "arch": { "type": "string" },
                "captured_sets": { "type": "integer" },
                "probe_cpu_hz": { "type": "integer" },
                "elapsed_ms": { "type": "number" },
                "achieved_hz": { "type": "number" },
                "late_frames": { "type": "integer" },
                "decode": { "type": "string" },
                "output_file": { "type": ["string", "null"] },
                "preview_truncated": { "type": "boolean" },
                "samples": { "type": "array" }
            }
        })),
        "probex_ram_speed_test" => Some(json!({
            "type": "object",
            "required": ["session_id", "address", "path", "speed"],
            "properties": {
                "session_id": { "type": "integer" },
                "address": { "type": "string" },
                "path": { "type": "string" },
                "speed": { "type": "object" }
            }
        })),
        "probex_jtag_raw" => Some(json!({
            "type": "object",
            "required": ["session_id"],
            "properties": {
                "session_id": { "type": "integer" },
                "version": { "type": "string" },
                "max_cycles": { "type": "integer" },
                "capabilities": { "type": "string" },
                "jtag_freq_bitmap": { "type": "array" },
                "cjtag_freq_bitmap": { "type": "array" },
                "bit_count": { "type": "integer" },
                "tdo_hex": { "type": "string" },
                "captured_segments": { "type": "array" },
                "devices_found": { "type": "integer" },
                "devices": { "type": "array" },
                "idcodes": { "type": "array" },
                "segments": { "type": "array" }
            }
        })),
        "probex_cjtag_oscan1" => Some(json!({
            "type": "object",
            "required": ["session_id"],
            "properties": {
                "session_id": { "type": "integer" },
                "escape_edges": { "type": "integer" },
                "format": { "type": "string" },
                "state": { "type": "string" },
                "zero_bit_scans": { "type": "integer" },
                "idcodes": { "type": "array" }
            }
        })),
        "probex_riscv_dmi" => Some(json!({
            "type": "object",
            "properties": {
                "session_id": { "type": "integer" },
                "version": { "type": "integer" },
                "hartsel_bits": { "type": "integer" },
                "abstractcs": { "type": "string" },
                "sbcs": { "type": "string" },
                "capabilities": { "type": "string" },
                "datacount": { "type": "integer" },
                "progbufsize": { "type": "integer" },
                "sbasize": { "type": "integer" },
                "sbaccess_mask": { "type": "string" },
                "address": { "type": "string" },
                "reg": { "type": "string" },
                "value": { "type": "integer" },
                "dec": { "type": "integer" },
                "hex": { "type": "string" },
                "written": { "type": "string" },
                "dmstatus": { "type": "string" },
                "dmcontrol": { "type": "string" }
            }
        })),
        "probex_monitor" => Some(json!({
            "type": "object",
            "required": ["stream_id", "state"],
            "properties": {
                "stream_id": { "type": "integer" },
                "state": { "type": "string" },
                "status": { "type": "string" },
                "session_id": { "type": "integer" },
                "core": { "type": "object" },
                "arch": { "type": "string" },
                "ap": { "type": "integer" },
                "hart": { "type": ["integer", "null"] },
                "control_addr": { "type": "string" },
                "channel": { "type": "integer" },
                "empty_poll_us": { "type": "integer" },
                "buffer_bytes": { "type": "integer" },
                "cached_bytes": { "type": "integer" },
                "received_bytes": { "type": "integer" },
                "host_overwritten_bytes": { "type": "integer" },
                "generation": { "type": "string" },
                "initial_cursor": { "type": "string" },
                "end_cursor": { "type": "string" },
                "first_cursor": { "type": "string" },
                "next_cursor": { "type": "string" },
                "oldest_cursor": { "type": "string" },
                "data_base64": { "type": "string" },
                "bytes": { "type": "integer" },
                "dropped_before": { "type": "integer" },
                "polls": { "type": "integer" },
                "empty_polls": { "type": "integer" },
                "max_chunk_bytes": { "type": "integer" },
                "max_poll_gap_us": { "type": "integer" },
                "backlog_at_last_poll": { "type": "boolean" },
                "target_dropped_bytes": { "type": ["integer", "null"] },
                "read_error": { "type": ["string", "null"] }
            }
        })),
        "probex_cpu_trace" => Some(json!({
            "type": "object",
            "required": ["state", "stats"],
            "properties": {
                "state": { "type": "string" },
                "input_bytes": { "type": "integer" },
                "events": { "type": "array" },
                "stats": { "type": "object" }
            }
        })),
        "probex_cpu_monitor" => Some(json!({
            "type": "object",
            "required": ["state"],
            "properties": {
                "session_id": { "type": "integer" },
                "view_id": { "type": "integer" },
                "state": { "type": "string" },
                "polls": { "type": "integer" },
                "bytes": { "type": "integer" },
                "events": { "type": "integer" },
                "samples": { "type": "integer" },
                "lost_records": { "type": "integer" },
                "duplicate_records": { "type": "integer" },
                "malformed_records": { "type": "integer" },
                "ignored_bytes": { "type": "integer" },
                "buffered_bytes": { "type": "integer" },
                "last_stats": { "type": ["object", "null"] },
                "last_error": { "type": ["string", "null"] }
            }
        })),
        "probex_view" => Some(json!({
            "type": "object",
            "properties": {
                "version": { "type": "integer" },
                "view_id": { "type": "integer" },
                "revision": { "type": "integer" },
                "state": { "type": "string" },
                "theme": { "type": "string" },
                "source": { "type": "string" },
                "window_id": { "type": ["integer", "null"] },
                "reused": { "type": "boolean" },
                "window": { "type": "object" },
                "complete": { "type": "boolean" },
                "file_path": { "type": "string" },
                "capture_error": { "type": ["string", "null"] },
                "rtt": { "type": ["object", "null"] },
                "columns": { "type": "array" },
                "samples": { "type": "array" },
                "next_seq": { "type": ["integer", "null"] },
                "dropped_before": { "type": "integer" },
                "clock": { "type": ["string", "null"] },
                "recording": { "type": ["object", "null"] },
                "trace_clock": { "type": ["string", "null"] },
                "trace_preview": { "type": "array" },
                "snapshot": { "type": ["object", "null"] },
                "trace_spans": { "type": "integer" },
                "snapshot_core": { "type": ["string", "null"] },
                "bindings": { "type": "array" },
                "sampling": { "type": ["object", "null"] },
                "view": { "type": "object" },
                "actions": { "type": "array" },
                "widgets": { "type": "array" },
                "scalar_types": { "type": "array" },
                "themes": { "type": "array" },
                "default_theme": { "type": "string" },
                "sources": { "type": "array" },
                "sample_cache_capacity": { "type": "integer" },
                "trace_cache_capacity": { "type": "integer" }
            }
        })),
        "probex_spi" => Some(json!({
            "type": "object",
            "required": ["probe"],
            "properties": {
                "probe": { "type": "string" },
                "supported": { "type": "boolean" },
                "tunnel": { "type": "integer" },
                "version": { "type": ["string", "null"] },
                "instances": { "type": "array" },
                "actual_hz": { "type": ["integer", "null"] },
                "clocks": { "type": "array" },
                "repeat": { "type": "integer" },
                "sequence_bytes": { "type": "integer" },
                "completed": { "type": "integer" },
                "responses": { "type": "array" },
                "unconfirmed_steps": { "type": "integer" },
                "step_error": { "type": ["string", "null"] },
                "close_error": { "type": ["string", "null"] },
                "bytes_written": { "type": "integer" },
                "output_file": { "type": ["string", "null"] }
            }
        })),
        "probex_gpio" => Some(json!({
            "type": "object",
            "properties": {
                "supported": { "type": "boolean" },
                "version": { "type": ["string", "null"] },
                "instances": { "type": "array" },
                "gpio_session": { "type": "integer" },
                "lease_id": { "type": "integer" },
                "granted_mask": { "type": "integer" },
                "now_tick": { "type": "integer" },
                "expires_tick": { "type": "integer" },
                "tick": { "type": "integer" },
                "output_mask": { "type": "integer" },
                "output_high": { "type": "integer" },
                "sampled_mask": { "type": "integer" },
                "sampled_high": { "type": "integer" },
                "op_id": { "type": "integer" },
                "accepted": { "type": "boolean" },
                "cancel_requested": { "type": "boolean" },
                "state": { "type": "integer" },
                "primary": { "type": "integer" },
                "cleanup": { "type": "integer" },
                "flags": { "type": "integer" },
                "failed_step": { "type": ["integer", "null"] },
                "completed": { "type": "integer" },
                "started_tick": { "type": "integer" },
                "ended_tick": { "type": "integer" },
                "armed_tick": { "type": "integer" },
                "baseline_valid": { "type": "integer" },
                "baseline_high": { "type": "integer" },
                "step_records": { "type": "integer" },
                "edge_records": { "type": "integer" },
                "next_cursor": { "type": "integer" },
                "unconfirmed_mask": { "type": "integer" },
                "records": { "type": "array" }
            }
        })),
        _ => None,
    }
}
