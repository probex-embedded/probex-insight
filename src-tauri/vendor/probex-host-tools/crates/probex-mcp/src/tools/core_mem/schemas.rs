// SPDX-License-Identifier: BSD-3-Clause

//! JSON schemas and tool specs for core control, registers, memory, and breakpoints.

use serde_json::{json, Value};

use crate::tools::{ToolAnnotations, ToolSpec};

fn core_control_schema() -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["status", "capabilities", "stop_snapshot", "wait_stop", "trigger_candidates", "step_past_owned", "halt", "resume", "step", "reset", "control_all", "fence_i", "configure_semihosting", "native_caps", "operation_result"],
                "default": "status"
            },
            "session_id": { "type": "integer" },
            "ap": { "type": "integer", "description": "Cortex-M MEM-AP index" },
            "if_stop_id": { "type": ["integer", "string"], "description": "Guard resume/step or match stop for trigger_candidates/step_past_owned" },
            "token": { "type": ["integer", "string"], "description": "Mutation token for operation_result" },
            "slot_mask": { "type": ["integer", "string"], "description": "Optional 1..4-bit trigger slot mask for trigger_candidates" },
            "after_stop_id": { "type": ["integer", "string"], "description": "For wait_stop: wait for newer stop" },
            "timeout_ms": { "type": "integer", "minimum": 0, "maximum": 5000, "default": 1000, "description": "wait_stop timeout (0=poll once)" },
            "steps": { "type": "integer", "default": 1 },
            "reset_kind": {
                "type": "string",
                "enum": ["ndm", "hart", "tap", "system", "soc_write", "soft", "nreset_pulse", "nreset_assert", "nreset_release", "nreset_query"],
                "default": "ndm"
            },
            "halt_on_reset": { "type": "boolean", "default": false },
            "reset_request": {
                "type": "object", "description": "Structured RISC-V reset request",
                "required": ["kind", "delay"],
                "properties": {
                    "kind": { "type": "string", "enum": ["ndm", "hart", "tap", "soc_write", "soft"] },
                    "halt": { "type": "boolean" },
                    "delay": { "type": "object", "required": ["min_ms", "default_ms", "max_ms"], "properties": {
                        "min_ms": { "type": "integer" }, "default_ms": { "type": "integer" }, "max_ms": { "type": "integer" }
                    } },
                    "writes": { "type": "array", "maxItems": 4, "items": { "type": "object", "required": ["addr", "value", "mask"], "properties": {
                        "addr": { "type": "integer" }, "value": { "type": "integer" }, "mask": { "type": "integer" }
                    } } },
                    "gpcr": { "type": "object", "required": ["ir_addr", "ir_data", "ir_bits", "address_bits", "address", "mask"], "properties": {
                        "ir_addr": { "type": "integer" }, "ir_data": { "type": "integer" }, "ir_bits": { "type": "integer" },
                        "address_bits": { "type": "integer" }, "address": { "type": "integer" }, "mask": { "type": "integer" }
                    } }
                }
            },
            "resume": { "type": "boolean", "default": false, "description": "control_all: true=resume, false=halt" },
            "enabled": { "type": "boolean", "default": true },
            "hook_addr": { "type": ["integer", "string"] }
        }
    });
    let context_options = json!({
        "context": {
            "type": "string",
            "enum": ["brief", "fault", "breakpoint", "core", "debug"],
            "description": "Cortex-M: brief/fault capture key or SCB fault registers; core captures 20 regs on halt/step/stop_snapshot/wait_stop/immediate re-stop. RISC-V debug returns 16 argument, stack, PC and trap registers in one batch. RV32: brief/fault read core/trap CSRs; breakpoint adds ELF source, CFI stack, params, locals and globals (requires loaded symbols). Paths support .field, [i], .*, [*], .**, *ptr, ptr->field. Never repeat a control action on context_error."
        },
        "variables": {"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"maxItems":16,"description":"ELF globals (pointer hops require pointer_ranges)."},
        "parameters": {"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"maxItems":16,"description":"Breakpoint context: filter current parameters (omit=up to 16, []=skip)."},
        "locals": {"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"maxItems":16,"description":"Breakpoint context: filter current locals (omit=up to 16, []=skip)."},
        "pointer_ranges":{"type":"array","maxItems":4,"description":"Breakpoint context: allowed CPU RAM intervals for indirect pointer dereferences (up to 3 hops).","items":{"type":"object","additionalProperties":false,"required":["address","length"],"properties":{
            "address":{"type":["integer","string"]},
            "length":{"type":"integer","minimum":1,"maximum":65536}
        }}},
        "pointer_bytes":{"type":"integer","minimum":1,"maximum":1024,"default":256,"description":"Indirect pointer read budget in bytes."},
        "callers":{"type":"array","maxItems":4,"description":"Breakpoint context: caller scopes by frame index (1..max_frames-1).","items":{"type":"object","required":["frame"],"additionalProperties":false,"properties":{
            "frame":{"type":"integer","minimum":1,"maximum":31},
            "parameters":{"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"maxItems":16},
            "locals":{"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"maxItems":16}
        }}},
        "max_frames": {"type": "integer", "minimum": 1,"maximum": 32,"default": 8}
    });
    if let (Some(properties), Value::Object(options)) =
        (schema["properties"].as_object_mut(), context_options)
    {
        properties.extend(options);
    }
    schema
}

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "probex_core_control",
            description: "Control CPU execution and inspect stops (halt, resume, step, reset, stop_snapshot, wait_stop, native_caps, operation_result, trigger_candidates, step_past_owned).",
            input_schema: core_control_schema(),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_register_dump",
            description: "Batched register snapshot. For halted WCH/RISC-V use group=debug for PC, stack, arguments and trap CSRs in one batch.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "group": {
                        "type": "string",
                        "enum": ["gpr", "core", "fpu", "csr_debug", "all", "custom", "debug"],
                        "default": "gpr"
                    },
                    "names": {
                        "type": "array",
                        "items": { "type": "string" }
                    },
                    "ap": { "type": "integer" },
                    "if_stop_id": { "type": ["integer", "string"] }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_register_batch",
            description: "Ordered batched register reads/writes across RISC-V CSR/GPR, Cortex-M core, or ARM DP/AP.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "mode": {
                        "type": "string",
                        "enum": ["auto", "riscv_csr", "riscv_gpr", "arm_core", "arm_dap"],
                        "default": "auto"
                    },
                    "dap_access": { "type": "string", "enum": ["raw", "completed"], "default": "raw" },
                    "if_stop_id": { "type": ["integer", "string"] },
                    "execution": { "type": "string", "enum": ["auto", "firmware_required", "legacy"], "default": "auto" },
                    "max_packets": { "type": "integer", "minimum": 1 },
                    "ops": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "op": { "type": "string", "enum": ["read", "write"], "default": "read" },
                                "name": { "type": "string" },
                                "csr": { "type": ["integer", "string"] },
                                "value": { "type": ["integer", "string"], "default": 0 },
                                "ap_not_dp": { "type": "boolean", "default": false },
                                "ap": { "type": "integer" },
                                "reg_offset": { "type": ["integer", "string"] },
                                "check_overrun": { "type": "boolean", "default": false },
                                "line_reset": { "type": "boolean", "default": false }
                            }
                        }
                    },
                    "ap": { "type": "integer" }
                },
                "required": ["ops"]
            }),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_memory_read",
            description: "For RVSWD use auto and a contiguous SRAM range (up to 12288 bytes). Use exact for MMIO. Read target memory (RISC-V auto/sba/progbuf/abstract/code/flash/exact, scattered SBA addresses, or ARM MEM-AP / exact sparse reads) with formatted output or file export.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "address": { "type": ["integer", "string"] },
                    "length": { "type": ["integer", "string"], "default": 4096 },
                    "addresses": {
                        "type": "array",
                        "items": { "type": ["integer", "string"] }
                    },
                    "reads": { "type": "array", "minItems": 1, "items": {
                        "type": "object", "required": ["address"], "properties": {
                            "ap": {"type":"integer"}, "address": {"type":["integer","string"]},
                            "width": {"type":"integer","enum":[1,2,4],"default":4}
                        }
                    } },
                    "max_packets": { "type": "integer", "minimum": 1 },
                    "execution": { "type": "string", "enum": ["auto", "firmware_required"] },
                    "path": {
                        "type": "string",
                        "enum": ["auto", "sba", "progbuf", "abstract", "code", "flash", "exact"],
                        "default": "auto"
                    },
                    "width": { "type": "integer", "enum": [1, 2, 4, 8], "default": 4 },
                    "ap": { "type": "integer" },
                    "format": {
                        "type": "string",
                        "enum": ["hexdump", "hex_words", "hex_bytes", "base64", "ascii"],
                        "default": "hexdump"
                    },
                    "output_file": { "type": "string" }
                }
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_memory_write",
            description: "Write target memory (RISC-V auto/sba/progbuf/abstract/exact or ARM MEM-AP) from hex, base64, UTF-8 text, or file.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "address": { "type": ["integer", "string"] },
                    "data_hex": { "type": "string" },
                    "data_base64": { "type": "string" },
                    "text": { "type": "string" },
                    "file_path": { "type": "string" },
                    "path": { "type": "string", "enum": ["auto", "sba", "progbuf", "abstract", "exact"], "default": "auto" },
                    "width": { "type": "integer", "enum": [1, 2, 4, 8], "default": 4 },
                    "ap": { "type": "integer" }
                },
                "required": ["address"]
            }),
            annotations: ToolAnnotations::control(true, false),
        },
        ToolSpec {
            name: "probex_breakpoints",
            description: "Manage RISC-V breakpoints/watchpoints and native Cortex-M FPB breakpoints and DWT watchpoints.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "action": {
                        "type": "string",
                        "enum": ["list_bp", "set_bp", "clear_bp", "enable_bp", "disable_bp", "edit_flash_bp", "flash_recovery", "execution_isolation", "set_wp", "clear_wp", "list_wp", "wp_caps"],
                        "default": "list_bp"
                    },
                    "address": { "type": ["integer", "string"] },
                    "symbol": { "type": "string" },
                    "source": { "type": "string" },
                    "kind": { "type": "string", "enum": ["hardware", "software"], "default": "hardware" },
                    "ap": { "type": "integer" },
                    "point_id": { "type": ["integer", "string"] },
                    "wp_mode": { "type": "string", "enum": ["read", "write", "read_write"], "default": "write" },
                    "wp_size": { "type": "integer", "enum": [0, 1, 2, 4, 8] },
                    "wp_access_size": { "type": "integer", "enum": [0, 1, 2, 4, 8], "default": 0 },
                    "wp_length": { "type": ["integer", "string"], "default": 1 },
                    "wp_value": { "type": ["integer", "string"] },
                    "wp_value_mask": { "type": ["integer", "string"], "default": 0 },
                    "add_addrs": { "type": "array", "items": { "type": ["integer", "string"] } },
                    "remove_addrs": { "type": "array", "items": { "type": ["integer", "string"] } }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
    ]
}
