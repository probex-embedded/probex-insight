// SPDX-License-Identifier: BSD-3-Clause
// PC delivery never waits for secondary panels. Keep only the latest store
// revision and bound coalescing even when the WebView suspends animation frames.
export function panelFrames(notify: () => void,
  request = (cb: FrameRequestCallback) => requestAnimationFrame(cb),
  cancel = (id: number) => cancelAnimationFrame(id),
  defer = (cb: () => void) => {
    const id = setTimeout(cb, 32);
    return () => clearTimeout(id);
  }) {
  let frame: number | undefined;
  let cancelDeferred: (() => void) | undefined;
  function flush() {
    frame = undefined;
    if (cancelDeferred) {
      cancelDeferred();
      cancelDeferred = undefined;
      update();
    }
  }
  function update() {
    if (frame !== undefined) {
      // A single isolated update needs no timer. Only arm it when a newer
      // stop would otherwise depend entirely on a pending frame callback.
      cancelDeferred ??= defer(() => {
        if (frame !== undefined) cancel(frame);
        flush();
      });
      return;
    }
    frame = request(flush);
    notify();
  }
  function reset() {
    if (frame !== undefined) cancel(frame);
    cancelDeferred?.();
    frame = undefined;
    cancelDeferred = undefined;
  }
  return { update, reset };
}
