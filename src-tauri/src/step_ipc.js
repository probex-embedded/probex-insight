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
  const parse = JSON.parse;
  const key = __STEP_KEY__;
  const prefix = cmd => '{"cmd":' + stringify(cmd) + ',"__TAURI_INVOKE_KEY__":' + stringify(key);
  const stop = prefix('probex_ob_capture');
  const memory = prefix('cortex_debug_arm');
  const rtt = prefix('probex_v2_send');

  // Listen on WebView2's host channel, never on the page's window message
  // event. A receipt is valid for one outstanding request in this document.
  const replies = new Map();
  const webview = window.chrome?.webview;
  const newReceipt = typeof webview?.addEventListener === 'function' &&
    window.crypto?.randomUUID?.bind(window.crypto);
  if (newReceipt) webview.addEventListener('message', event => {
    const receipt = event.data?.probeReceipt;
    if (typeof receipt === 'string') replies.get(receipt)?.(event.data.value);
  });

  function submit(header, body, signal, instruction = false) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) throw Error('Debug session changed');
      let callback, error, timer;
      const ticket = header === memory && newReceipt ? newReceipt() : undefined;
      let done = false;
      const abort = () => finish(reject, Error('Debug session changed'));
      function finish(fn, result) {
        if (done) return;
        done = true;
        if (ticket) replies.delete(ticket);
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        api.unregisterCallback(callback);
        api.unregisterCallback(error);
        fn(result);
      }
      const success = value => finish(resolve, value);
      callback = api.transformCallback(success);
      error = api.transformCallback(reason => finish(reject, reason));
      // An uncertain submission is never resubmitted through fetch.
      // Source execution and run-to own their deadlines in Rust. A monitored
      // cursor may run indefinitely until a stop, cancellation or disconnect.
      signal?.addEventListener('abort', abort, { once: true });
      if (instruction)
        timer = setTimeout(() => finish(reject, Error('Missing instruction step receipt')), 2000);
      try {
        if (ticket) replies.set(ticket, success);
        const options = ticket
          ? ',"options":{"headers":{"x-probex-receipt":"' + ticket + '"}}' : '';
        post(header + options + ',"callback":' + callback + ',"error":' + error + ',"payload":' + body + '}');
      } catch (e) {
        finish(reject, e);
      }
    });
  }

  Object.defineProperty(api, 'captureStop', {
    value: async (payload, signal) => {
      const body = stringify(payload);
      const { action, point, plan, onRunning } = parse(body);
      const cursor = action === 'resume' && /^__CHANNEL__:[0-9]+$/.test(onRunning);
      if (action !== 'step' && !(action === 'runTo' && point) && !cursor)
        throw Error('Expected step, runTo or monitored cursor');
      return submit(stop, body, signal, action === 'step' && plan?.repeat && !plan.source);
    },
  });

  // WebView2 can send short requests directly to the same Tauri handlers.
  // Check the serialized object so a custom toJSON cannot change the command
  // after admission. Keep the command names and invoke key inside this closure.
  if (window.chrome?.webview) Object.defineProperty(api, 'probeTransfer', {
    // Return submit's promise directly. Keep validation failures asynchronous
    // and never submit again if delivery or acknowledgement fails.
    value: (cmd, payload, signal) => {
      try {
        const body = stringify(payload);
        const { action, frame } = parse(body);
        if (cmd === 'cortex_debug_arm' &&
            (action === 'read_memory' || action === 'write_memory' || action === 'halted_status'))
          return submit(memory, body, signal);
        if (cmd === 'probex_v2_send' && Array.isArray(frame) &&
            ((frame[0] === 3 && frame[6] === 8) ||
             (frame[0] === 1 && (frame[6] === 0x31 || frame[6] === 0x38))))
          return submit(rtt, body, signal);
        throw Error('Expected memory, halted monitor or RTT request');
      } catch (error) {
        return Promise.reject(error);
      }
    },
  });
})();
