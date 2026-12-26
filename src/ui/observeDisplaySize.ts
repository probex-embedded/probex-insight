// SPDX-License-Identifier: BSD-3-Clause

// Share a single resolution watcher across all plots in this webview.
const subscribers = new Set<() => void>();
let stopWatching: (() => void) | undefined;

function watchResolution() {
  let ratio = window.devicePixelRatio;
  const query = () => window.matchMedia(`(resolution: ${ratio}dppx)`);
  let resolution = query();
  const check = () => {
    if (ratio === window.devicePixelRatio) return;
    ratio = window.devicePixelRatio;
    resolution.removeEventListener('change', check);
    resolution = query();
    resolution.addEventListener('change', check);
    subscribers.forEach(resize => resize());
  };
  resolution.addEventListener('change', check);
  window.addEventListener('resize', check);
  // Chromium can silently change DPR while the CSS viewport stays the same.
  // Only read the ratio on this fallback path. No layout work unless it changed.
  const fallback = window.setInterval(check, 250);
  return () => {
    window.clearInterval(fallback);
    window.removeEventListener('resize', check);
    resolution.removeEventListener('change', check);
  };
}

export function observeDisplaySize(element: HTMLElement, resize: () => void) {
  const observer = new ResizeObserver(resize);
  observer.observe(element);
  subscribers.add(resize);
  stopWatching ??= watchResolution();
  resize();
  return () => {
    observer.disconnect();
    subscribers.delete(resize);
    if (!subscribers.size) {
      stopWatching?.();
      stopWatching = undefined;
    }
  };
}
