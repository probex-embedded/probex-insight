// SPDX-License-Identifier: BSD-3-Clause
// Tauri 2 message IPC. Only install on the bundled main workbench document.
// Capture the native sender at document start. Never pass the invoke key to
// application callbacks, payload serializers, or a page-supplied sender.
(() => {
  const api = window.__TAURI_INTERNALS__;
  if (window !== window.top || api?.metadata?.currentWindow?.label !== 'main' ||
      !['tauri:', 'http:', 'https:'].includes(location.protocol) ||
      location.host !== 'tauri.localhost' && !(location.protocol === 'tauri:' && location.host === 'localhost') ||
      typeof window.ipc?.postMessage !== 'function' ||
      typeof api.transformCallback !== 'function' || typeof api.unregisterCallback !== 'function') return;

  const post = window.ipc.postMessage.bind(window.ipc);
  const stringify = JSON.stringify;
  const key = __STEP_KEY__;
  const prefix = '{"cmd":"probex_ob_capture","__TAURI_INVOKE_KEY__":' + stringify(key);
  Object.defineProperty(api, 'captureStop', {
    value: (payload, signal) => new Promise((resolve, reject) => {
      const body = stringify(payload);
      const { action, point, plan, onRunning } = JSON.parse(body);
      const cursor = action === 'resume' && /^__CHANNEL__:[0-9]+$/.test(onRunning);
      if (action !== 'step' && !(action === 'runTo' && point) && !cursor)
        throw Error('Expected step, runTo or monitored cursor');
      if (signal?.aborted) throw Error('Debug session changed');
      let callback, error, timer;
      const abort = () => finish(reject, Error('Debug session changed'));
      function finish(fn, result) {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        api.unregisterCallback(callback);
        api.unregisterCallback(error);
        fn(result);
      }
      callback = api.transformCallback(value => finish(resolve, value));
      error = api.transformCallback(reason => finish(reject, reason));
      // An uncertain submission is never resubmitted through fetch.
      // Source execution and run-to own their deadlines in Rust. A monitored
      // cursor may run indefinitely until a stop, cancellation or disconnect.
      signal?.addEventListener('abort', abort, { once: true });
      if (action === 'step' && plan?.repeat && !plan.source)
        timer = setTimeout(() => finish(reject, Error('Missing instruction step receipt')), 2000);
      try {
        post(prefix + ',"callback":' + callback + ',"error":' + error + ',"payload":' + body + '}');
      } catch (e) {
        finish(reject, e);
      }
    }),
  });
})();
