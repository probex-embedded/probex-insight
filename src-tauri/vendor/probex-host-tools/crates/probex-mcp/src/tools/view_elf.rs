// SPDX-License-Identifier: BSD-3-Clause

use std::path::Path;

use probex_symbols::ElfImage;

pub(super) use probex_symbols::{Location, Scalar};

use super::ToolError;

pub(super) fn resolve(
    path: &Path,
    requests: &[(&str, Option<Scalar>)],
) -> Result<Vec<Location>, ToolError> {
    let image = ElfImage::load(path).map_err(elf_error)?;
    requests
        .iter()
        .map(|(symbol, scalar)| {
            image
                .resolve_variable_with_scalar(symbol, *scalar)
                .map_err(elf_error)
        })
        .collect()
}

fn elf_error(error: probex_symbols::SymbolError) -> ToolError {
    ToolError::runtime(
        "elf_binding",
        error.to_string(),
        Some("Use the ELF linked for the running target and a fixed-address variable"),
    )
}
