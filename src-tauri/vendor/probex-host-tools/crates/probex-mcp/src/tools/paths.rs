// SPDX-License-Identifier: BSD-3-Clause

//! Unified artifact and output path validation enforced against `AgentSafetyPolicy`.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::parse;
use crate::state::McpContext;
use crate::tools::ToolError;

/// Canonicalize an existing input artifact, enforce a regular-file check and byte
/// ceiling, and verify it resides under `ctx.policy.allowed_artifact_roots`.
pub(crate) fn validate_artifact(
    ctx: &McpContext,
    path: &str,
    max_bytes: u64,
    kind: &str,
) -> Result<PathBuf, ToolError> {
    let canonical = fs::canonicalize(path).map_err(|error| {
        ToolError::runtime(
            "io_error",
            format!("cannot access {kind} path '{path}': {error}"),
            Some("Use an existing regular file inside an allowed artifact root"),
        )
    })?;
    let metadata = fs::metadata(&canonical).map_err(|error| {
        ToolError::runtime("io_error", format!("cannot stat {kind}: {error}"), None)
    })?;
    if !metadata.is_file() {
        return Err(ToolError::runtime(
            "invalid_file",
            format!("{kind} path must name a regular file"),
            None,
        ));
    }
    if metadata.len() > max_bytes {
        return Err(ToolError::runtime(
            "file_too_large",
            format!("{kind} exceeds the {max_bytes}-byte limit"),
            None,
        ));
    }
    ensure_allowed_path(ctx, &canonical)?;
    Ok(canonical)
}

/// Resolve a new or existing output file target against `ctx.policy.allowed_artifact_roots`
/// without allowing symlink escape outside the configured sandbox.
pub(crate) fn validate_output_path(ctx: &McpContext, path: &str) -> Result<PathBuf, ToolError> {
    if path.trim().is_empty() {
        return Err(ToolError::invalid_params("output path cannot be empty"));
    }
    let path = PathBuf::from(path);
    let target = if path.exists() {
        let canonical = fs::canonicalize(&path).map_err(|error| {
            ToolError::runtime(
                "io_error",
                format!("cannot access output path '{}': {error}", path.display()),
                None,
            )
        })?;
        let metadata = fs::metadata(&canonical).map_err(|error| {
            ToolError::runtime(
                "io_error",
                format!("cannot stat output path '{}': {error}", canonical.display()),
                None,
            )
        })?;
        if !metadata.is_file() {
            return Err(ToolError::runtime(
                "invalid_file",
                "output path must name a regular file",
                None,
            ));
        }
        canonical
    } else {
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent = fs::canonicalize(parent).map_err(|error| {
            ToolError::runtime(
                "io_error",
                format!(
                    "cannot access output directory '{}': {error}",
                    parent.display()
                ),
                None,
            )
        })?;
        match path.file_name() {
            Some(name) => parent.join(name),
            None => {
                return Err(ToolError::invalid_params(
                    "output path must include a file name",
                ))
            }
        }
    };
    ensure_allowed_path(ctx, &target)?;
    Ok(target)
}

/// Verify a canonicalized path falls within `ctx.policy.allowed_artifact_roots`.
pub(crate) fn ensure_allowed_path(ctx: &McpContext, canonical: &Path) -> Result<(), ToolError> {
    if ctx.policy.allowed_artifact_roots.is_empty() {
        return Err(ToolError::runtime(
            "policy_denied",
            "path_outside_allowed_roots",
            Some("No allowed artifact roots are configured (pass --allow-artifact-root or --allow-any-path)"),
        ));
    }
    let allowed = ctx.policy.allowed_artifact_roots.iter().any(|root| {
        fs::canonicalize(root)
            .map(|root| canonical.starts_with(root))
            .unwrap_or(false)
    });
    if !allowed {
        return Err(ToolError::runtime(
            "policy_denied",
            "path_outside_allowed_roots",
            Some("Pass --allow-artifact-root or --allow-any-path on the MCP/daemon policy"),
        ));
    }
    Ok(())
}

/// Load binary payload bytes from inline arguments or a sandbox-validated `file_path`.
pub(crate) fn load_payload_bytes(
    ctx: &McpContext,
    args: &Value,
    max_bytes: u64,
    kind: &str,
) -> Result<Vec<u8>, ToolError> {
    if let Some(inline) = parse::load_inline_payload_bytes(args)? {
        if inline.len() as u64 > max_bytes {
            return Err(ToolError::runtime(
                "file_too_large",
                format!("{kind} exceeds the {max_bytes}-byte limit"),
                None,
            ));
        }
        return Ok(inline);
    }
    if let Some(path) = parse::opt_str(args, "file_path") {
        let canonical = validate_artifact(ctx, path, max_bytes, kind)?;
        return fs::read(&canonical).map_err(|e| {
            ToolError::runtime(
                "io_error",
                format!("failed to read {kind} '{}': {e}", canonical.display()),
                None,
            )
        });
    }
    Err(ToolError::invalid_params(
        "provide one of 'data_hex', 'data_base64', 'text', or 'file_path'",
    ))
}
