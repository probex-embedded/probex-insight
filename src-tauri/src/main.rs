// SPDX-License-Identifier: BSD-3-Clause
// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    probex_insight_lib::run()
}
