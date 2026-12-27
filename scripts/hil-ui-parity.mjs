// SPDX-License-Identifier: BSD-3-Clause
// Run only with dedicated browser/desktop test profiles and an authorized WebUSB probe.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chrome, desktop, wait } from './ui-driver.mjs';

const { SERIAL, ELF, SDK, PC = '2c44', TRACE, XIP_CONFIRM } = process.env;
assert(SERIAL && ELF && (TRACE || XIP_CONFIRM || SDK), 'Require SERIAL, ELF, and SDK, TRACE=1 or XIP_CONFIRM=1');
assert.match(SERIAL, /^PXOB-[A-Z0-9]+$/);
const bytes = (await readFile(ELF)).toString('base64');
async function run(ui) {
  const {js} = ui;
  const click = (selector, text = '') => js(`
    const e = [...document.querySelectorAll(arguments[0])].find(b => !b.disabled &&
      (!arguments[1] || b.textContent.trim() === arguments[1]));
    if (e) e.click(); return !!e;`, selector, text);
  const pc = () => js('return document.querySelector("[data-testid=toolbar-pc]")?.textContent');
  const released = () => js('return !!document.querySelector("[data-testid=disconnect-probe]:enabled")');
  const attached = () => js('return !!document.querySelector("[data-testid=release-target]:enabled")');
  let started = false;
  try {
    assert(await js('return !document.querySelector("[data-testid=release-target], [data-testid=disconnect-probe]")'));
    await js(`localStorage.setItem('probex.locale','en-US');
      localStorage.setItem('probex.manualTarget.v1','hpm5100evk');
      localStorage.setItem('probex.selectedSerial.v1',arguments[0]);`, SERIAL);
    await ui.reload();
    await delay(1000);
    await wait('probe and board', () => js(`const probe=document.querySelector('select[aria-label="Select Probe"]');
      return probe?.value === arguments[0] && !probe.selectedOptions[0].textContent.includes("Offline") &&
        document.body.innerText.includes("HPM5100EVK");`, SERIAL));
    await wait('attach target', () => click('[data-testid=attach-target]'));
    started = true;
    await wait('attached', attached);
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
      await wait('start trace', () => click('[data-testid=start-trace]'));
      const count = () => js(`return Number(document.querySelector('[data-trace-count]')?.dataset.traceCount || 0)`);
      const first = await wait('trace data', count);
      await delay(1000);
      const last = await count();
      assert(await click('[data-testid=stop-trace]'));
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
      if (started && await js('return !!document.querySelector("[data-testid=release-target]")')) {
        await click('[data-testid=stop-trace]');
        await wait('reset', () => click('button[title=Reset]'));
        await wait('reset complete', attached);
        await click('button[title^="Run ("]');
        await wait('release target', () => click('[data-testid=release-target]'));
        await wait('target released', released);
      }
      // Releasing the target keeps the USB session open for another attach.
      if (started && await released()) {
        assert(await click('[data-testid=disconnect-probe]'));
        await wait('probe disconnected', () => js('return !document.querySelector("[data-testid=disconnect-probe]")'));
        if (ui.sources) await wait('WebUSB closed', () => js(
          'return navigator.usb.getDevices().then(ds => !ds.some(d => d.serialNumber === arguments[0] && d.opened))', SERIAL));
      }
    } finally { await ui.close(); }
  }
}
const native = await run(await desktop());
console.log('Desktop', native);
const web = await run(await chrome());
console.log('WebUSB', web);
assert.deepEqual(web, native);
