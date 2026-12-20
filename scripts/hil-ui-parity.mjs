// SPDX-License-Identifier: BSD-3-Clause
// Run only with dedicated browser/desktop test profiles and an authorized WebUSB probe.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

const { SERIAL, ELF, DESKTOP, SDK, PC = '2c44', TRACE, XIP_CONFIRM, CDP = '38122', DRIVER = '17444',
  WEB_URL = 'http://127.0.0.1:38121/' } = process.env;
assert(SERIAL && ELF && DESKTOP && (TRACE || XIP_CONFIRM || SDK), 'Require SERIAL, ELF, DESKTOP, and SDK, TRACE=1 or XIP_CONFIRM=1');
assert.match(SERIAL, /^PXOB-[A-Z0-9]+$/);
assert.match(WEB_URL, /^http:\/\/127\.0\.0\.1:\d+\/$/);
const bytes = (await readFile(ELF)).toString('base64');
async function desktop() {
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
    close: () => request('', undefined, 'DELETE'),
  };
}
async function chrome() {
  const pages = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = pages.find(p => p.url === WEB_URL && p.type === 'page');
  assert(page, 'Open the test URL in a dedicated Chrome profile');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, 'open');
  let id = 0;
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
      const reply = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
      return reply.result.value;
    },
    async sources() {
      const {root} = await call('DOM.getDocument');
      const {nodeId} = await call('DOM.querySelector', {nodeId: root.nodeId, selector: 'input[aria-label="Open source files"]'});
      await call('DOM.setFileInputFiles', {nodeId, files: [SDK + '/samples/hello_world/src/hello_world.c', SDK + '/boards/hpm5100evk/board.c']});
    },
    reload: () => call('Page.reload'),
    close: () => socket.close(),
  };
}
async function wait(label, check) {
  for (let n = 0; n < 200; n++) {
    const result = await check();
    if (result) return result;
    await delay(150);
  }
  throw Error('Timeout: ' + label);
}
async function run(ui) {
  const {js} = ui;
  const click = (selector, text = '') => js(`
    const e = [...document.querySelectorAll(arguments[0])].find(b => !b.disabled &&
      (!arguments[1] || b.textContent.trim() === arguments[1]));
    if (e) e.click(); return !!e;`, selector, text);
  const pc = () => js('return document.querySelector("[data-testid=toolbar-pc]")?.textContent');
  let attached = false;
  try {
    assert(await js('return ![...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Disconnect")'));
    await js(`localStorage.setItem('probex.locale','en-US');
      localStorage.setItem('probex.manualTarget.v1','hpm5100evk');
      localStorage.setItem('probex.selectedSerial.v1',arguments[0]);`, SERIAL);
    await ui.reload();
    await delay(1000);
    await wait('probe and board', () => js(`const probe=document.querySelector('select[aria-label="Select Probe"]');
      return probe?.value === arguments[0] && !probe.selectedOptions[0].textContent.includes("Offline") &&
        document.body.innerText.includes("HPM5100EVK");`, SERIAL));
    await wait('connect', () => click('button','Connect'));
    attached = true;
    await wait('attached', () => js('return [...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Disconnect"&&!b.disabled)'));
    await js(`const input=document.querySelector('input[accept^=".elf"]');
      const transfer=new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(arguments[0]),c=>c.charCodeAt(0))],'parity.elf'));
      input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true}));`, bytes);
    await wait('image destination', () => js(`return document.body.innerText.includes("parity.elf") &&
      document.querySelector('[data-testid=destination]')?.textContent.includes(arguments[0])`, XIP_CONFIRM ? 'Flash XIP' : 'RAM'));
    const engine = await js('return document.querySelector("[data-debug-engine]")?.dataset.debugEngine');
    assert.equal(engine, ui.sources ? (process.env.WEB_ENGINE || 'wasm') : 'native');
    await wait('download', () => click('button','Download & Debug'));
    if (XIP_CONFIRM) {
      const dialog = await wait('flash confirmation', () => js('return document.querySelector("[role=alertdialog]")?.innerText'));
      assert(await click('[role=alertdialog] button', 'Cancel'));
      assert(dialog.includes('parity.elf') && dialog.includes('Flash XIP') && dialog.includes(SERIAL));
      return [SERIAL, ...dialog.match(/0x[0-9a-f]+/gi)];
    }
    await wait('main', async () => Number(await pc()) === parseInt(PC,16));
    await delay(1200);
    if (TRACE) {
      assert(await click('button[title^="Run ("]'));
      await delay(1000);
      if (!await click('.dv-tab','Trace Timeline')) {
        assert(await click('button[title=Panels]'));
        assert(await js(`const e=[...document.querySelectorAll('[role=menuitem]')].find(e=>e.textContent.trim().startsWith('Trace Timeline'));
          e?.click();return !!e;`));
      }
      await wait('start trace', () => click('button','开始采集'));
      const count = () => js(String.raw`return Number(document.body.innerText.match(/RTT 轮询暂停 · (\d+) 条记录/)?.[1]||0)`);
      const first = await wait('trace data', count);
      await delay(1000);
      const last = await count();
      assert(await click('button','停止采集'));
      assert(last > first);
      console.log('SystemView', first, last);
      await wait('halt', () => click('button[title^="Halt ("]'));
      await delay(1000);
      await js(`const t=[...document.querySelectorAll('.dv-tab')].find(e=>e.textContent.trim()==='RTOS Tasks');
        for(const type of ['pointerdown','mousedown','mouseup','click']) t?.dispatchEvent(new PointerEvent(type,{bubbles:true}));`);
      const tasks = await wait('RTOS tasks', () => js(`const table=[...document.querySelectorAll('table')].find(t=>t.innerText.includes('TCB / PC'));
        const names=[...(table?.querySelectorAll("tbody tr")??[])].map(row=>row.cells[0].firstElementChild.textContent.trim());
        return names.length ? names.sort() : null;`));
      return [PC, 'events increasing', tasks];
    }
    await ui.sources?.();
    const rows = [];
    for (const [key, address] of [['',0x2c44],['F10',0x2c48],['F11',0x3680],['Shift+F11',0x2c4c]]) {
      assert(await click('button[title=Source]'));
      if (key) await wait(key, () => click('button[title$="(' + key + ')"]'));
      await wait('pc ' + key, async () => Number(await pc()) === address);
      const line = await wait('source line', () => js('return document.querySelector("[data-source-line][data-current=true]")?.innerText.trim()'));
      assert(await click('button[title=Mixed]'));
      await wait('mixed', () => js('return Number(document.querySelector("[data-instruction-address][aria-current=step]")?.dataset.instructionAddress)===arguments[0]',address));
      rows.push([address, line.split('\n')[0]]);
    }
    return rows;
  } finally {
    try {
      if (attached) {
        await click('button','停止采集');
        await wait('reset', () => click('button[title=Reset]'));
        await delay(1000);
        await click('button[title^="Run ("]');
        await wait('disconnect', () => click('button','Disconnect'));
        await delay(600);
      }
    } finally { await ui.close(); }
  }
}
const native = await run(await desktop());
console.log('Desktop', native);
const web = await run(await chrome());
console.log('WebUSB', web);
assert.deepEqual(web, native);
