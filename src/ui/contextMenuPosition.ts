// SPDX-License-Identifier: BSD-3-Clause
import type { CSSProperties } from 'react';

// Viewport units track a resize even if the panel doesn't render again.
// Percentages in translate refer to the menu's own localized dimensions.
export function contextMenuPosition({ x, y }: { x: number; y: number }): CSSProperties {
  return {
    position: 'fixed',
    left: 0,
    top: 0,
    maxHeight: 'calc(100dvh - 12px)',
    overflowY: 'auto',
    transform: `translate(clamp(6px, ${x}px, 100dvw - 100% - 6px), clamp(6px, ${y}px, 100dvh - 100% - 6px))`,
  };
}
