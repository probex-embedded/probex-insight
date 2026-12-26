// SPDX-License-Identifier: BSD-3-Clause
// Use disposable profiles. No probe, ELF or board is required.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chrome, desktop, wait } from './ui-driver.mjs';

const panels = ['Code / Disasm', 'Explorer', 'Registers & SVD', 'Watch & Locals', 'Memory Hex',
  'RTT / UART', 'PC Profiling', 'Live Scope', 'RTOS Tasks', 'Trace Timeline',
  'Fault Inspector', 'ELF Inspector', 'Probe & Flash'];

async function checkThemeDrawer(js) {
  const canvas = () => js("return document.documentElement.style.getPropertyValue('--oz-canvas')");
  const pick = text => js(`const b=[...document.querySelectorAll('dialog[open] button')]
    .find(b=>b.textContent.startsWith(arguments[0])); b?.click(); return !!b;`, text);
  const original = await canvas();
  await js(`document.querySelector('button[title^="Switch curated themes"]').click()`);
  await wait('theme dialog focus', () => js('return !!document.activeElement.closest("dialog[open]")'));
  const selected = await js(`return document.querySelector('dialog button[aria-pressed="true"]').textContent`);
  assert(await pick('Customize Palette'));
  await wait('color picker', () => js('return !!document.querySelector("dialog input[type=color]")'));
  await js(`const input=document.querySelector('dialog input[type=color]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'#ff00aa');
    input.dispatchEvent(new Event('change',{bubbles:true}));`);
  await wait('theme preview', async () => await canvas() === '#FF00AA');
  assert(await pick('Curated Themes'));
  await wait('reselect original theme', () => pick(selected));
  await wait('theme restored', async () => await canvas() === original);
  assert(await js(`const b=document.querySelector('dialog button[aria-label=Close]');
    const r=b.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    if (!b.contains(hit)) return false; b.click(); return true;`), 'Top bar must not cover the drawer close button');
  await wait('theme trigger refocused', () => js(`return document.activeElement.matches('button[title^="Switch curated themes"]')`));
  assert.equal(await canvas(), original);
  console.log('PASS theme drawer focus, preview rollback and close');
}

async function check(ui) {
  const {js} = ui;
  const tabs = () => js('return [...document.querySelectorAll(".dv-tab")].map(t=>t.textContent.trim())');
  const count = async name => (await tabs()).filter(t => t === name).length;
  const action = title => js(`const b=document.querySelector('button[title^="'+arguments[0]+'"]');
    if (!b || b.disabled) return false; b.click(); return true;`, title);
  const reload = async () => {
    await ui.reload();
    await delay(800);
    await wait('workbench', async () => (await tabs()).length);
  };
  const [main, ...others] = await ui.windows();
  assert.equal(others.length, 0, 'Start with one workbench window');
  await wait('startup', async () => (await tabs()).length);
  assert(!await js('return !!document.querySelector("[data-debug-engine]")'), 'Use a fresh test profile without an ELF');
  await js("localStorage.setItem('probex.locale','en-US')");
  await reload();
  await checkThemeDrawer(js);
  assert(await action('Maximize panel group'));
  await wait('restore maximized group', () => action('Restore panel layout'));

  async function detach(name) {
    const before = await ui.windows();
    await js(`const tab=[...document.querySelectorAll('.dv-tab')].find(t=>t.textContent.trim()===arguments[0]);
      for (const type of ['pointerdown','mousedown','pointerup','mouseup','click'])
        tab.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerType:'mouse',isPrimary:true}));`, name);
    await wait('active tab ' + name, () => js(`const tab=[...document.querySelectorAll('.dv-tab.dv-active-tab')].find(t=>t.textContent.trim()===arguments[0]);
      const b=tab?.closest('.dv-groupview')?.querySelector('button[title^=Detach]');
      if (!b) return false; b.click(); return true;`,name));
    await wait('park ' + name, async () => (await count(name)) === 0);
    const child = await wait('new window', async () => (await ui.windows()).find(h => !before.includes(h)));
    await ui.select(child);
    await wait('child ' + name, () => js(`return !!document.querySelector('main') &&
      document.querySelector('header')?.innerText.includes(arguments[0]) && !!new URLSearchParams(location.search).get('detachId');`, name));
    return child;
  }

  async function returned(child, name) {
    await ui.select(main);
    await wait('return ' + name, async () => (await count(name)) === 1);
    await wait('close child', async () => !(await ui.windows()).includes(child));
  }
  let independentMemory;
  for (const panel of panels) {
    const previous = await tabs();
    if (panel === 'Memory Hex') assert(await action('New Memory'));
    else if (!previous.includes(panel)) {
      assert(await action('Panels'));
      assert(await js(`const e=[...document.querySelectorAll('[role=menuitem]')].find(e=>e.textContent.trim().startsWith(arguments[0]));
        e?.click();return !!e;`, panel));
    }
    const name = panel === 'Memory Hex' ? await wait('memory instance', async () =>
      (await tabs()).find(t => t.startsWith('Memory #') && !previous.includes(t))) : panel;
    if (panel === "Memory Hex") independentMemory = name;
    const child = await detach(name);
    await wait('dock back', () => js(`const b=[...document.querySelectorAll('header button')].find(e=>e.textContent.trim()==='Dock back');
      b?.click(); return !!b;`));
    await returned(child, name);
    console.log('PASS', name);
  }
  const memory = (await tabs()).filter(t => t.startsWith('Memory #'));
  assert(memory.length >= 2);
  assert(independentMemory);
  const child = await detach(independentMemory);
  const address = '0x00200810';
  await js(`const input=document.querySelector('main input[placeholder^="0x"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,arguments[0]);
    input.dispatchEvent(new Event('input',{bubbles:true}));`, address);
  await js(`document.querySelector('main input[placeholder^="0x"]').form.requestSubmit()`);
  await wait('address change', () => js('return document.querySelector("main input")?.placeholder===arguments[0]',address));
  await delay(300);
  await ui.closeWindow();
  await returned(child, 'Mem ' + address);
  assert.equal(await count('Memory #1'), 1);
  console.log('PASS close without Dock back, preserve independent memory address');
  const first = await detach('Explorer');
  await ui.select(main);
  const second = await detach('Watch & Locals');
  await ui.select(main);
  assert(await action('Panels'));
  assert(await js(`const b=[...document.querySelectorAll('button')].find(t=>t.textContent.includes('Recover all detached panels'));
    b?.click(); return !!b;`));
  await returned(first, 'Explorer');
  await returned(second, 'Watch & Locals');
  console.log('PASS recover both windows');
  await delay(600);
  const saved = (await tabs()).sort();
  const pending = await detach('RTT / UART');
  await ui.select(main);
  await reload();
  await returned(pending, 'RTT / UART');
  assert.deepEqual((await tabs()).sort(), saved);
  console.log('PASS reload persisted layout');
}

for (const driver of [desktop, chrome]) {
  console.log(driver.name);
  const ui = await driver();
  try { await check(ui); }
  finally { await ui.close(); }
}
