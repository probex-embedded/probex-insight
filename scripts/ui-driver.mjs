// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

const { DESKTOP, SDK, CDP = '38122', DRIVER = '17444', WEB_URL = 'http://127.0.0.1:38121/' } = process.env;
assert.match(WEB_URL, /^http:\/\/127\.0\.0\.1:\d+\/$/);
assert(DESKTOP, 'Set DESKTOP to the absolute path to the test binary');

export async function desktop() {
  let base = 'http://127.0.0.1:' + DRIVER;
  async function request(path, data, method = 'POST') {
    const r = await fetch(base + path, {method, body: JSON.stringify(data),
      headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(30000)});
    const {value} = await r.json();
    if (!r.ok) throw Error(value.message);
    return value;
  }
  const session = await request('/session', {capabilities: {alwaysMatch: {
    'webkitgtk:browserOptions': {binary: DESKTOP, args: []},
  }}});
  base += '/session/' + session.sessionId;
  return {
    js: (script, ...args) => request('/execute/sync', {script,args}),
    reload: () => request('/refresh', {}),
    windows: () => request('/window/handles', undefined, 'GET'),
    select: handle => request('/window', {handle}),
    closeWindow: () => request('/window', undefined, 'DELETE'),
    close: () => request('', undefined, 'DELETE'),
  };
}
export async function chrome() {
  const pages = async () => (await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json())
    .filter(p => p.type === 'page' && (p.url === WEB_URL || p.url.startsWith(WEB_URL + '?popout=')));
  const main = (await pages()).find(p => p.url === WEB_URL);
  assert(main, 'Open the test URL in a dedicated Chrome profile');
  let socket;
  let selected;
  async function select(handle) {
    const page = (await pages()).find(p => p.id === handle);
    assert(page, 'Missing browser window');
    socket?.close();
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open');
    selected = handle;
    // Connecting a CDP socket alone leaves the previous popup focused.
    await call('Page.bringToFront');
  }
  let id = 0;
  await select(main.id);
  // Commands are issued sequentially, never concurrently with the desktop session.
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(method + ' timed out')), 30000);
      socket.onmessage = event => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        clearTimeout(timer);
        if (msg.error || msg.result.exceptionDetails) reject(Error(msg.error?.message ?? msg.result.exceptionDetails.text));
        else resolve(msg.result);
      };
      socket.send(JSON.stringify({id: ++id, method, params}));
    });
  }
  return {
    async js(script, ...args) {
      const expression = '(function(){' + script + '}).apply(null,' + JSON.stringify(args) + ')';
      const reply = await call('Runtime.evaluate', {expression, userGesture: true, returnByValue: true, awaitPromise: true});
      return reply.result.value;
    },
    async sources() {
      const {root} = await call('DOM.getDocument');
      const {nodeId} = await call('DOM.querySelector', {nodeId: root.nodeId, selector: 'input[aria-label="Open source files"]'});
      await call('DOM.setFileInputFiles', {nodeId, files: [SDK + '/samples/hello_world/src/hello_world.c', SDK + '/boards/hpm5100evk/board.c']});
    },
    windows: async () => (await pages()).map(p => p.id),
    select,
    closeWindow: () => call('Target.closeTarget', {targetId: selected}),
    reload: () => call('Page.reload'),
    close: () => socket.close(),
  };
}
export async function wait(label, check) {
  for (let n = 0; n < 200; n++) {
    const result = await check();
    if (result) return result;
    await delay(150);
  }
  throw Error('Timeout: ' + label);
}
