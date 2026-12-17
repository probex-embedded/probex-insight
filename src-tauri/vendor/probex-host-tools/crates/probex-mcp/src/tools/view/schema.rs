// SPDX-License-Identifier: BSD-3-Clause

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::super::view_elf::Scalar;
use super::super::{ToolAnnotations, ToolError, ToolSpec};

pub const NAME: &str = "probex_view";
pub const ACTIONS: &[&str] = &[
    "capabilities",
    "package",
    "layout",
    "theme",
    "start",
    "open",
    "read",
    "publish",
    "stop",
    "close",
    "save",
    "load",
    "record_start",
    "record_stop",
    "replay",
];
pub const TYPES: &[&str] = &[
    "bool", "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64",
];
pub const EVENT_CAPACITY: usize = 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Signal {
    pub id: String,
    pub symbol: String,
    pub label: String,
    #[serde(default)]
    pub unit: String,
    #[serde(default)]
    color: Option<String>,
    range: Option<[f64; 2]>,
    #[serde(rename = "type", default)]
    pub scalar: Option<Scalar>,
    #[serde(default = "one")]
    pub scale: f64,
    #[serde(default)]
    pub offset: f64,
}

fn one() -> f64 {
    1.0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Number,
    Gauge,
    Progress,
    Bars,
    Trend,
    Waveform,
    Digital,
    Xy,
    Status,
    Table,
    Timeline,
    Events,
    CallStack,
    Exception,
}

impl Kind {
    pub const ALL: &[Self] = &[
        Self::Number,
        Self::Gauge,
        Self::Progress,
        Self::Bars,
        Self::Trend,
        Self::Waveform,
        Self::Digital,
        Self::Xy,
        Self::Status,
        Self::Table,
        Self::Timeline,
        Self::Events,
        Self::CallStack,
        Self::Exception,
    ];

    fn signal_count(self) -> std::ops::RangeInclusive<usize> {
        match self {
            Self::Number | Self::Gauge | Self::Progress | Self::Status => 1..=1,
            Self::Xy => 2..=2,
            Self::Timeline | Self::Events | Self::CallStack | Self::Exception => 0..=0,
            _ => 1..=8,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Widget {
    kind: Kind,
    title: Option<String>,
    #[serde(default)]
    signals: Vec<String>,
    window_ms: Option<u32>,
    #[serde(default = "default_span")]
    span: u8,
}

fn default_span() -> u8 {
    1
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    #[default]
    Light,
    Dark,
}

impl Theme {
    pub const ALL: &[Self] = &[Self::Light, Self::Dark];
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    pub title: String,
    #[serde(default)]
    pub theme: Theme,
    pub rows: Vec<Vec<Widget>>,
}

impl Layout {
    pub fn validate(&self, signals: &[Signal]) -> Result<(), ToolError> {
        let by_id: BTreeMap<_, _> = signals.iter().map(|s| (s.id.as_str(), s)).collect();
        if self.title.trim().is_empty()
            || self.title.chars().count() > 100
            || self.rows.is_empty()
            || self.rows.len() > 8
        {
            return Err(ToolError::invalid_params("view needs a title and 1–8 rows"));
        }
        for row in &self.rows {
            if row.is_empty() || row.len() > 4 {
                return Err(ToolError::invalid_params("each row needs 1–4 widgets"));
            }
            for widget in row {
                if !widget.kind.signal_count().contains(&widget.signals.len())
                    || !(1..=4).contains(&widget.span)
                    || widget.window_ms.is_some_and(|t| !(1..=60_000).contains(&t))
                    || widget
                        .title
                        .as_ref()
                        .is_some_and(|s| s.chars().count() > 100)
                {
                    return Err(ToolError::invalid_params(format!(
                        "invalid {:?} widget configuration",
                        widget.kind
                    )));
                }
                let sources: Vec<_> = widget
                    .signals
                    .iter()
                    .map(|id| {
                        by_id.get(id.as_str()).copied().ok_or_else(|| {
                            ToolError::invalid_params(format!("undefined signal '{id}'"))
                        })
                    })
                    .collect::<Result<_, _>>()?;
                let common_axis = matches!(widget.kind, Kind::Bars | Kind::Trend | Kind::Waveform);
                let needs_scale =
                    common_axis || matches!(widget.kind, Kind::Gauge | Kind::Progress | Kind::Xy);
                if needs_scale && sources.iter().any(|s| s.range.is_none()) {
                    return Err(ToolError::invalid_params(
                        "a gauge, progress bar or chart requires signal ranges",
                    ));
                }
                if common_axis && sources.iter().any(|s| s.unit != sources[0].unit) {
                    return Err(ToolError::invalid_params(
                        "signals on a common axis must have matching units",
                    ));
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TraceSpan {
    start_ms: f64,
    end_ms: f64,
    lane: String,
    label: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TraceBatch {
    pub clock_id: String,
    pub spans: Vec<TraceSpan>,
}

impl TraceBatch {
    pub fn valid(&self) -> bool {
        valid_text(&self.clock_id, 80)
            && self.spans.len() <= EVENT_CAPACITY
            && self.spans.iter().all(|span| {
                span.start_ms.is_finite()
                    && span.end_ms.is_finite()
                    && span.start_ms >= 0.0
                    && span.end_ms < 1e12
                    && span.end_ms >= span.start_ms
                    && valid_text(&span.lane, 80)
                    && valid_text(&span.label, 120)
            })
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StackFrame {
    pc: String,
    function: String,
    file: Option<String>,
    line: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Field {
    label: String,
    value: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub core_id: String,
    stop_id: Option<u64>,
    #[serde(default)]
    frames: Vec<StackFrame>,
    #[serde(default)]
    exception: Vec<Field>,
}

impl Snapshot {
    pub fn validate(&self) -> bool {
        valid_text(&self.core_id, 80)
            && self.frames.len() <= 64
            && self.exception.len() <= 64
            && (self.stop_id.is_some() || (self.frames.is_empty() && self.exception.is_empty()))
            && self.frames.iter().all(|f| {
                valid_text(&f.pc, 32)
                    && valid_text(&f.function, 192)
                    && f.file.as_ref().is_none_or(|s| valid_text(s, 512))
            })
            && self
                .exception
                .iter()
                .all(|f| valid_text(&f.label, 100) && valid_text(&f.value, 512))
    }
}

pub fn valid_text(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control)
}

pub fn spec() -> ToolSpec {
    let layout_schema = json!({
        "type": "object",
        "required": ["title", "rows"],
        "additionalProperties": false,
        "properties": {
            "title": { "type": "string" },
            "theme": { "enum": Theme::ALL, "default": Theme::default() },
            "rows": { "type": "array", "minItems": 1, "maxItems": 8, "items": {
                "type": "array", "minItems": 1, "maxItems": 4, "items": {
                    "type": "object", "required": ["kind"], "additionalProperties": false, "properties": {
                        "kind": { "enum": Kind::ALL }, "title": { "type": "string" },
                        "signals": { "type": "array", "maxItems": 8, "items": { "type": "string" } },
                        "window_ms": { "type": "integer", "minimum": 1, "maximum": 60000 },
                        "span": { "type": "integer", "minimum": 1, "maximum": 4 }
                    }
                }
            }}
        }
    });
    ToolSpec {
        name: NAME,
        description: "Manage a live monitoring view from ARM ELF variables, trace spans, or snapshots (capabilities, package, layout, start/open/read, preset save/load, record/replay).",
        input_schema: json!({
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": { "enum": ACTIONS },
                "version": { "enum": [1], "default": 1 },
                "view_id": { "type": "integer", "minimum": 1 },
                "theme": { "enum": Theme::ALL },
                "session_id": { "type": "integer" },
                "elf": { "type": "string", "description": "ELF matching target image" },
                "ap": { "type": "integer", "minimum": 0, "maximum": 255 },
                "period_us": { "type": "integer", "minimum": 0, "maximum": 250000, "default": 1000, "description": "Sample period us (0=free-running with strict=false)" },
                "strict": { "type": "boolean", "default": false },
                "rtt": { "type": "object", "required": ["control_addr"], "additionalProperties": false,
                    "description": "Concurrent RTT up-channel during 4B strict SWD",
                    "properties": {
                        "control_addr": { "type": "integer", "minimum": 0, "maximum": 4294967295u32 },
                        "channel": { "type": "integer", "minimum": 0, "maximum": 15, "default": 0 }
                    }
                },
                "signals": { "type": "array", "maxItems": 32, "items": {
                    "type": "object", "required": ["id", "symbol", "label"], "additionalProperties": false,
                    "properties": {
                        "id": { "type": "string" }, "symbol": { "type": "string" },
                        "label": { "type": "string" }, "unit": { "type": "string" },
                        "color": { "type": "string", "pattern": "^#[0-9a-fA-F]{6}$" },
                        "type": { "enum": TYPES },
                        "range": { "type": "array", "minItems": 2, "maxItems": 2, "items": {"type": "number"} },
                        "scale": { "type": "number", "default": 1 }, "offset": { "type": "number", "default": 0 }
                    }
                }},
                "view": layout_schema,
                "after_seq": {"type": "integer", "minimum": 0},
                "limit": {"type": "integer", "minimum": 1, "maximum": 512},
                "file_path": {"type": "string", "description": "Preset/recording path (save/record_start require new file)"},
                "show": {"type": "boolean", "default": false},
                "speed": {"type": "number", "minimum": 0.1, "maximum": 20, "default": 1},
                "trace": {"type": "object", "required": ["clock_id", "spans"], "properties": {
                    "clock_id": {"type": "string"}, "spans": {"type": "array", "maxItems": EVENT_CAPACITY, "items": {
                        "type": "object", "required": ["start_ms", "end_ms", "lane", "label"], "properties": {
                            "start_ms": {"type": "number"}, "end_ms": {"type": "number"},
                            "lane": {"type": "string"}, "label": {"type": "string"}
                        }
                    }}
                }},
                "snapshot": {"type": "object", "required": ["core_id", "stop_id"], "properties": {
                    "core_id": {"type": "string"}, "stop_id": {"type": ["integer", "null"]},
                    "frames": {"type": "array", "maxItems": 64, "items": {
                        "type": "object", "required": ["pc", "function"], "properties": {
                            "pc": {"type": "string"}, "function": {"type": "string"},
                            "file": {"type": "string"}, "line": {"type": "integer"}
                        }
                    }},
                    "exception": {"type": "array", "maxItems": 64, "items": {
                        "type": "object", "required": ["label", "value"], "properties": {
                            "label": {"type": "string"}, "value": {"type": "string"}
                        }
                    }}
                }}
            }
        }),
        annotations: ToolAnnotations::control(false, false),
    }
}

pub fn validate_signals(signals: &[Signal]) -> Result<(), ToolError> {
    let mut ids = BTreeSet::new();
    if signals.len() > 32
        || signals.iter().any(|s| {
            !valid_text(&s.id, 64)
                || !ids.insert(&s.id)
                || !valid_text(&s.symbol, 200)
                || !valid_text(&s.label, 80)
                || s.unit.chars().count() > 20
                || s.color.as_ref().is_some_and(|color| {
                    color.len() != 7
                        || !color.starts_with('#')
                        || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
                })
                || !s.scale.is_finite()
                || !s.offset.is_finite()
                || s.range.is_some_and(|[a, b]| {
                    !(a.is_finite() && b.is_finite() && (b - a).is_finite() && b > a)
                })
        })
    {
        return Err(ToolError::invalid_params(
            "invalid signal identifier, metadata, scale or range",
        ));
    }
    Ok(())
}
