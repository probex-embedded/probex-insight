// SPDX-License-Identifier: BSD-3-Clause
import type { DesktopHostKind } from '../types/debugger';

interface HostBindings {
  __TAURI_INTERNALS__?: { invoke?: unknown };
  probexNative?: { invoke?: unknown };
  ozonexNative?: { invoke?: unknown };
}

export function detectDesktopHost(bindings: HostBindings = globalThis.window as HostBindings): DesktopHostKind {
  if (typeof bindings?.__TAURI_INTERNALS__?.invoke === 'function') return 'tauri';
  const preload = bindings?.probexNative ?? bindings?.ozonexNative;
  return typeof preload?.invoke === 'function' ? 'electron' : 'browser';
}
