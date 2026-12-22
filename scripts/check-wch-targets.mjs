// SPDX-License-Identifier: BSD-3-Clause
// Same isolated profiles as check-cortex-targets. Never connect a probe.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import hashes from '../catalog/wch/isp-hashes.json' with { type: 'json' };
import { chrome, desktop, wait } from './ui-driver.mjs';

async function check({js}) {
  const model = () => js('return document.querySelector("[data-target-model]")?.innerText');
  const before = await wait('target selector', model);
  await js('document.querySelector("[data-target-model]").click()');
  await wait('complete picker', () => js(`const chip = [...document.querySelectorAll('[data-target-dialog] button')]
    .find(b => /^(芯片|Chip).*7376/.test(b.innerText)); chip?.click(); return !!chip;`));
  async function search(query) {
    await js(`const input=document.querySelector('[data-target-search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,arguments[0]);
      input.dispatchEvent(new Event('input',{bubbles:true}));`, query);
  }
  for (const [group, count] of [['CH32H417/6/5',10],['CH32V407/467',7]]) {
    await search(group);
    const id = await wait(group, () => js(`const parts=document.querySelectorAll('[data-wch-part]');
      if(parts.length!==arguments[0]) return false;
      const b=parts[parts.length-1]; b.click(); return b.dataset.wchPart;`,count));
    await wait(id, () => js(`return document.querySelector('[data-wch-device][aria-pressed="true"]')?.dataset.wchDevice===arguments[0]`,id));
  }
  for (const [name, count, reason] of [['CH32V203C6U6',1,'probe-unknown'], ['CH564',1,'probe-unknown'],['CH645',1,'probe-unknown'],['CH32M006',1,'probe-unknown'],
    ['CH32V103C6T6',1,'probe-unknown'], ['CH32V103C8U6',1,'probe-unknown']]) {
    await search(name);
    await wait(name, () => js(`const rows=[...document.querySelectorAll('[data-wch-device]')];
      return rows.length===arguments[1] && rows.every(b=>b.innerText.includes(arguments[0]));`,name,count));
    for (let i=0;i<count;i++) {
      await js(`const b=document.querySelectorAll('[data-wch-device]')[arguments[0]];
        b.click(); b.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));`, i);
      assert(await js(`return document.querySelector('[data-wch-status]')?.dataset.wchStatus===arguments[0] &&
        [...document.querySelectorAll('[data-target-dialog] button')].some(b=>/^(Select Target|确认选择)$/.test(b.innerText)&&b.disabled);`,reason));
    }
  }
  for (const [query, selector] of [['STM32H747XIHx CM4','[data-builtin-device]'],['HPM5151','[data-target-col] button']]) {
    await search(query);
    await wait(query, () => js(`return !document.querySelector('[data-wch-status]') &&
      [...document.querySelectorAll(arguments[0])].some(b=>b.innerText.includes(arguments[1]));`,selector,query.split(' ')[0]));
  }
  assert.equal(await model(), before);
  for (const name of ['CH586','CH587','CH595','CH596','CH32H417QEU6','CH32V205VCT6','CH32V203CCT6','CH32V407KEU6','CH32V467RET6','CH32X305','CH32V004F6P1','CH32V103C8T6','CH32M007E8','CH571','CH584','CH569','CH570','CH583','CH585','CH592','CH32V002F4P6','CH32M030C8','CH32X035','CH643','CH32L103','CH32V003F4P6','CH32V203C8T6','CH32V307VCT6','CH32X315','CH32V407VET6']) {
    await search(name);
    if (name==='CH569' && existsSync('public/loaders/wch-ch569.bin')) {
      await wait(name, () => js(`const row=document.querySelector('[data-wch-device]');
        if (!row?.innerText.includes('CH569')) return false;
        row.click(); return true;`));
      await wait('local ISP status', () => js(`return /Code Flash|程序 Flash/.test(document.querySelector('[data-wch-status]')?.innerText);`));
      const hash = await js(`return fetch('/loaders/wch-ch569.bin').then(r=>r.arrayBuffer())
        .then(bytes=>crypto.subtle.digest('SHA-256',bytes))
        .then(hash=>Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join(''));`);
      assert.equal(hash, hashes.ch569);
      console.log('CH569 embedded ISP SHA-256 PASS');
    }
    await wait(name, () => js(`const row=document.querySelector('[data-wch-device]');
      if (!row?.innerText.includes(arguments[0])) return false;
      row.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true;`,name));
    await wait('WCH toolbar', () => js(`return !document.querySelector('[data-target-dialog]') &&
      document.querySelector('[data-target-model]').innerText.includes(arguments[0]) &&
      [...document.querySelectorAll('button')].some(b=>/Connect and Halt|连接并暂停/.test(b.innerText));`,name));
    if (name!=='CH32V407VET6') {
      await js('document.querySelector("[data-target-model]").click()');
      await wait('picker ready',()=>js('return !!document.querySelector("[data-target-search]")'));
    }
  }
}

for (const driver of [chrome, desktop]) {
  if (process.argv[2] && process.argv[2] !== driver.name) continue;
  const ui = await driver();
  try { await check(ui); console.log(driver.name, 'PASS WCH catalog and return to Cortex-M/HPM'); }
  finally { await ui.close(); }
}
