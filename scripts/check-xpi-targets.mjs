// SPDX-License-Identifier: BSD-3-Clause
// Use disposable, disconnected profiles as in check-cortex-targets.mjs.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chrome, desktop, wait } from './ui-driver.mjs';

async function check({ js, reload }) {
  const click = selector => js('document.querySelector(arguments[0]).click()', selector);
  const chips = () => js(`[...document.querySelectorAll('[data-target-dialog] button')].find(b=>/^(芯片|Chip)/.test(b.innerText)).click()`);
  const checked = () => js('return [...document.querySelectorAll("[data-xpi-enable]:checked")].map(el=>el.dataset.xpiEnable)');
  const toggle = name => click('[data-xpi-enable="' + name + '"]');
  const choose = name => click('[data-xpi-bank="' + name + '"]');
  const value = selector => js('return document.querySelector(arguments[0]).value', selector);
  const change = async (selector, value) => {
    await js(`const el=document.querySelector(arguments[0]);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,arguments[1]);
      el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));`, selector, String(value));
    await delay(60);
  };
  const saved = () => js('return JSON.parse(localStorage.getItem("probex.xpiFlashOptions.v2") || "{}")');
  const open = async () => {
    await wait('target selector', () => js('return !!document.querySelector("[data-target-model]")'));
    await click('[data-target-model]');
    await wait('target search', () => js('return !!document.querySelector("[data-target-search]")'));
  };
  const confirm = () => js('const buttons=document.querySelectorAll("[data-target-dialog] button");buttons[buttons.length-1].click()');
  const xpi0 = { header: 0xfcf90001, opt0: 5, opt1: 0 };
  const xpi1 = { header: 0xfcf90002, opt0: 4, opt1: 0x10e };
  const id = 'hpm6750xvmx';
  await open();
  await change('[data-target-search]', 'HPM6750xVMx');
  await chips();
  await wait('both controllers', () => js('return document.querySelectorAll("[data-xpi-bank]").length===2'));
  assert.deepEqual(await checked(), ['xpi0']);
  await choose('xpi1');
  assert.deepEqual(await checked(), ['xpi0']);
  await toggle('xpi0');
  assert.deepEqual(await checked(), []);
  assert(await js('const buttons=document.querySelectorAll("[data-target-dialog] button");return buttons[buttons.length-1].disabled'));
  await toggle('xpi0');
  await change('[data-xpi-freq]', 5);
  await toggle('xpi1');
  assert.deepEqual(await checked(), ['xpi0', 'xpi1']);
  await choose('xpi1');
  await click('[data-xpi-raw-toggle]');
  assert.equal(await value('[data-xpi-opt0]'), '0x7');
  await change('[data-xpi-opt0]', 'invalid');
  await choose('xpi0');
  const before = await saved();
  await confirm();
  assert.equal(await js('return document.querySelector("[data-xpi-bank=xpi1]").getAttribute("aria-pressed")'), 'true');
  assert.deepEqual(await saved(), before);
  await change('[data-xpi-header]', xpi1.header);
  await change('[data-xpi-opt0]', '0x4');
  await change('[data-xpi-opt1]', '0x10E');
  await click('[data-xpi-raw-toggle]');
  await confirm();
  const configured = await saved();
  assert.deepEqual(configured[id], { enabled: 'both', xpi0, xpi1 });
  await reload();
  await wait('restored target', () => js('return document.querySelector("[data-target-model]")?.innerText.includes("HPM6750xVMx")'));
  await open();
  assert.deepEqual(await checked(), ['xpi0', 'xpi1']);
  assert.equal(await value('[data-xpi-freq]'), '5');
  await choose('xpi1');
  assert.equal(await value('[data-xpi-freq]'), '4');
  await click('[data-xpi-reset]');
  await js('const buttons=document.querySelectorAll("[data-target-dialog] button");buttons[buttons.length-2].click()');
  assert.deepEqual(await saved(), configured);
  await open();
  await choose('xpi1');
  assert.equal(await value('[data-xpi-freq]'), '4');
  await click('[data-xpi-reset]');
  await confirm();
  const reset = await saved();
  assert.deepEqual(reset[id], { enabled: 'both', xpi0 });
  await open();
  await change('[data-target-search]', 'HPM6300EVK');
  await wait('dual board', () => js('return !!document.querySelector("[data-xpi-bank=xpi1]")'));
  assert.deepEqual(await checked(), ['xpi0']);
  await toggle('xpi1');
  await toggle('xpi0');
  assert.deepEqual(await checked(), ['xpi1']);
  await change('[data-xpi-freq]', 4);
  await confirm();
  const board = await saved();
  assert.deepEqual(board.hpm6300evk, { enabled: 'xpi1', xpi1: { ...xpi0, opt0: 4 } });
  assert.deepEqual(board[id], reset[id]);
  await open();
  assert.deepEqual(await checked(), ['xpi1']);
  await change('[data-target-search]', 'HPM5100EVK');
  assert.equal(await js('return document.querySelectorAll("[data-xpi-bank]").length'), 0);
  await change('[data-target-search]', 'HPM5E00EVK');
  assert.deepEqual(await checked(), ['xpi0', 'xpi0_hybrid']);
  await choose('xpi0_hybrid');
  await change('[data-xpi-freq]', 4);
  await choose('xpi0');
  assert.equal(await value('[data-xpi-freq]'), '4');
  await toggle('xpi0');
  await confirm();
  const hybrid = await saved();
  assert.deepEqual(hybrid.hpm5e00evk, { enabled: 'xpi0_hybrid', xpi0: { ...xpi1, opt1: 0x1000 } });
  await open();
  assert.deepEqual(await checked(), ['xpi0_hybrid']);
  await change('[data-target-search]', 'HPM5E31xGNx');
  await chips();
  assert.deepEqual(await checked(), ['xpi0', 'xpi0_hybrid']);
  assert.equal(await value('[data-xpi-freq]'), '5');
  await confirm();
  // A malformed persisted selection must not enable both Hybrid windows.
  await js(`const key = 'probex.xpiFlashOptions.v2';
    const profiles = JSON.parse(localStorage.getItem(key));
    profiles.hpm5e31xgnx = { enabled: 'xpi1' };
    localStorage.setItem(key, JSON.stringify(profiles));`);
  await reload();
  await wait('restored Hybrid chip', () => js('return document.querySelector("[data-target-model]")?.innerText.toLowerCase().includes("hpm5e31xgnx")'));
  await open();
  assert.deepEqual(await checked(), []);
  await toggle('xpi0_hybrid');
  await confirm();
  assert.deepEqual((await saved()).hpm5e31xgnx, { enabled: 'xpi0_hybrid' });
  return [configured, reset, board, hybrid];
}

let baseline;
for (const driver of [chrome, desktop]) {
  const ui = await driver();
  try {
    const result = await check(ui);
    if (baseline) assert.deepEqual(result, baseline);
    else baseline = result;
    console.log('PASS', driver.name, 'dual XPI validation, reload, reset and board isolation');
  } finally {
    await ui.close();
  }
}
