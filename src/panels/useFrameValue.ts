// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';
import { panelFrames } from '../engine/panelFrames';
import { useDebugStore } from '../stores';

// Keep the first update in the PC commit. If more stops arrive before
// the next frame, render only the latest one. Store writes never wait here.
const frameListeners = new Set<() => void>();
let stopFrames: (() => void) | undefined;
function subscribeFrame(notify: () => void) {
  frameListeners.add(notify);
  if (!stopFrames) {
    const publish = () => {
      for (const listener of frameListeners) listener();
    };
    const frames = panelFrames(publish);
    const off = useDebugStore.subscribe((s, prev) => {
      // List edits are discrete UI actions. They must not wait behind a
      // pending animation frame for a previous stop or another pin.
      if (
        s.selectedFrame !== prev.selectedFrame ||
        s.status !== prev.status ||
        s.snapshot.cycle < prev.snapshot.cycle ||
        s.snapshot.watchVariables.length !== prev.snapshot.watchVariables.length
      ) {
        frames.reset();
        publish();
      } else if (s.snapshot !== prev.snapshot || s.hardwareCallStack !== prev.hardwareCallStack) {
        frames.update();
      }
    });
    stopFrames = () => {
      off();
      frames.reset();
    };
  }
  return () => {
    frameListeners.delete(notify);
    if (!frameListeners.size) {
      stopFrames?.();
      stopFrames = undefined;
    }
  };
}
function inactivePanel() {
  return () => {};
}
export function useFrameValue<T>(select: (s: ReturnType<typeof useDebugStore.getState>) => T, active = true) {
  return React.useSyncExternalStore(active ? subscribeFrame : inactivePanel, () =>
    select(useDebugStore.getState())
  );
}
