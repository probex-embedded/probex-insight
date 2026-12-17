// SPDX-License-Identifier: BSD-3-Clause

use std::sync::{Arc, Mutex};

use super::view::{Cache, Signal};
use super::ToolError;

pub(super) struct Window {
    pub id: u64,
}

impl Window {
    pub fn open(_signals: &[Signal], _cache: Arc<Mutex<Cache>>) -> Result<Self, ToolError> {
        Err(ToolError::runtime(
            "feature_disabled",
            "legacy Tk viewer is disabled in this build",
            Some("Rebuild probex-mcp with --features legacy-tk-viewer, or use probex://view/{id} and Desktop native rendering"),
        ))
    }

    pub fn running(&self) -> bool {
        false
    }

    pub fn raise(&mut self) {}
}
