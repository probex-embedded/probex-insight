// SPDX-License-Identifier: BSD-3-Clause
// Use disposable, disconnected profiles as for test:dockview. No hardware writes.
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chrome, desktop, wait } from './ui-driver.mjs';

async function check({js, reload}) {
  const click = label => js(`const button = [...document.querySelectorAll('[data-target-dialog] button')]
    .find(b=>b.innerText.includes(arguments[0])&&!b.disabled);
    button?.click();return !!button;`, label);
  async function open() {
    assert(await js(`const b=document.querySelector('[data-target-model]');if(!b||b.disabled)return false;
      b.click();return true`));
    await wait('Cortex-M selector', async () => await js('return !!document.querySelector("input[placeholder=TARGETSEL]")') || await click('Cortex-M / DFP'));
    await wait('7,193 built-in targets', () => js('return [...document.querySelectorAll("[data-target-dialog]")].some(e=>e.textContent.includes("7193"))'));
  }
  async function search(value) {
    await js(`const el=document.querySelector('[data-target-dialog] input[placeholder*="Cortex-M"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,arguments[0]);
      el.dispatchEvent(new Event('input',{bubbles:true}));`,value);
  }
  async function selected(name) {
    await wait('select '+name,()=>js('return !document.querySelector("[data-target-dialog]")&&document.querySelector("[data-target-model]")?.innerText.includes(arguments[0])',name));
    return js('return localStorage.getItem("probex.manualTarget.v1")');
  }
  await wait('workbench',()=>js('return !!document.querySelector("[data-target-model]")'));
  // Both workbenches must expose the bundled catalog in the primary
  // selector without opening the advanced DFP dialog.
  async function primary(query) {
    await wait('open primary picker', () => js(`const b=document.querySelector('[data-target-model]');
      if (!b || b.disabled) return false; b.click();return true`));
    await wait('chip tab', () => js(`const b=[...document.querySelectorAll('[data-target-dialog] button')]
      .find(b=>/^(芯片|Chip).*7376/.test(b.innerText)); b?.click(); return !!b;`));
    await wait('22 vendors',()=>js(`return document.querySelectorAll('[data-target-col=vendor] button').length===22`));
    await js(`const el=document.querySelector('[data-target-search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,arguments[0]);
      el.dispatchEvent(new Event('input',{bubbles:true}));`, query);
    await wait(query,()=>js(`const buttons=document.querySelectorAll('[data-builtin-device]');
      if(buttons.length!==1 || buttons[0].dataset.builtinDevice!==arguments[0]) return false;
      buttons[0].dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true;`,query.split(' ')[0]));
  }
  // Capture the first committed vendor list, not the eventual result after a refresh.
  await js(`window.firstTargetList = null; const start = performance.now();
    const observer = new MutationObserver(() => {
      const dialog = document.querySelector('[data-target-dialog]');
      const vendors = dialog?.querySelectorAll('[data-target-col=vendor] button');
      if (!vendors?.length) return;
      observer.disconnect();
      window.firstTargetList = JSON.stringify({
        ms: Math.round(performance.now() - start), vendors: vendors.length,
        st: dialog.querySelector('button[title="STMicroelectronics"] span:last-child')?.textContent,
        totals: dialog.textContent.includes('7376') && dialog.textContent.includes('585'),
      });
    });
    observer.observe(document.body, {childList: true, subtree: true});
    document.querySelector('[data-target-model]').click();`);
  const first = JSON.parse(await wait('initial vendor list', () =>
    js('return window.firstTargetList')));
  assert.ok(first.totals);
  assert.ok((first.vendors === 22 && first.st === '3607') || (first.vendors === 14 && first.st === '242'));
  console.log('PASS first vendor list', first);
  await js('document.querySelector("[data-target-dialog] header button").click()');
  await primary('STM32H747XIHx CM4');
  const fromMain = await selected('STM32H747XIHx');
  assert.match(fromMain,/^pack:builtin:.*:CM4:3:disabled:/);
  await primary('MKE14Z128VLH7');
  await wait('primary automatic Flash routing',async()=>await click('Auto by address') || await click('按地址自动选择'));
  const fromNxp = await selected('MKE14Z128VLH7');
  assert.match(fromNxp,/:flash-auto$/);
  console.log('PASS primary selector 22 vendors, 7376 chip entries, CM4 AP3 and NXP automatic Flash');
  await open();
  await search('STM32H7P4IGK6');
  await wait('H7P4 1 MiB', () => click('STM32H7P4IGK6'));
  const h7p = await selected('STM32H7P4IGK6');
  assert.match(h7p, /:1:disabled:.*STM32H7Pxx\.xldr$/);
  console.log('PASS STM32H7P built-in XLDR selection on AP1');
  await open();
  await search('STM32H747XIHx CM4');
  await wait('H747 CM4',()=>click('STM32H747XIHx'));
  const dual = await selected('STM32H747XIHx');
  assert.equal(dual,fromMain);
  assert.match(dual,/^pack:builtin:.*:CM4:3:disabled:/);
  await reload();
  await delay(650);
  assert.equal(await selected('STM32H747XIHx'),dual);
  console.log('PASS catalog, processor selection and reload');
  await open();
  await search('MKE14Z128VLH7');
  await wait('MKE14Z128',()=>click('MKE14Z128VLH7'));
  await wait('automatic Flash routing',async()=>await click('Auto by address') || await click('按地址自动选择'));
  const automatic = await selected('MKE14Z128VLH7');
  assert.equal(automatic,fromNxp);
  assert.match(automatic,/:flash-auto$/);
  await reload();
  await delay(650);
  assert.equal(await selected('MKE14Z128VLH7'),automatic);
  console.log('PASS automatic program and data Flash selection and reload');
  await open();
  await search('LPC54005');
  await wait('LPC54005',()=>click('LPC54005'));
  await wait('explicit Flash bank',()=>click('LPC540xx_W25Q128JVFM'));
  const bank = await selected('LPC54005');
  assert.match(bank,/LPC540xx_W25Q128JVFM$/);
  console.log('PASS external Flash algorithm selection');
  await open();
  await search('STM32U575RITx');
  await wait('U575',()=>click('STM32U575RITx'));
  await wait('TrustZone required',()=>js(`return document.querySelector('[data-target-dialog]')?.innerText.includes('TrustZone') &&
    document.querySelector('[data-target-dialog]')?.innerText.match(/optional TrustZone|支持可选 TrustZone/) !== null`));
  await js(`const el=document.querySelector('[data-target-dialog] select');el.value='disabled';el.dispatchEvent(new Event('change',{bubbles:true}));`);
  await wait('U575 disabled',()=>click('STM32U575RITx'));
  const tz=await selected('STM32U575RITx');
  assert.match(tz,/:disabled:/);
  console.log('PASS explicit TrustZone choice');
  await open();
  await search('GD32W515PIQ6');
  const security = state => js(`const el=document.querySelector('[data-target-dialog] select');
    el.value=arguments[0]; el.dispatchEvent(new Event('change',{bubbles:true}));`, state);
  await security('secure');
  await wait('GD32W515', () => click('GD32W515PIQ6'));
  const available = () => js(`return [...document.querySelectorAll('[data-target-dialog] button')]
    .filter(b=>b.innerText.includes('SiP Flash') && !b.disabled).map(b=>b.innerText.split('\\n')[0])`);
  await wait('secure view', async () => (await available()).length === 1);
  assert.deepEqual(await available(), ['SiP Flash (TrustZone Secure)']);
  await security('non-secure');
  await wait('non-secure view', async () => (await available())[0]?.includes('Non-secure'));
  assert.deepEqual(await available(), ['SiP Flash (TrustZone Non-secure)']);
  await click('SiP Flash (TrustZone Non-secure)');
  const nonSecure = await selected('GD32W515PIQ6');
  assert.match(nonSecure, /:non-secure:/);
  console.log('PASS TrustZone views stay mutually exclusive');
  const g5 = [];
  for (const state of ['disabled', 'non-secure', 'secure']) {
    await open();
    await search('STM32G534C8T3');
    await security(state);
    await wait('G534', () => click('STM32G534C8T3'));
    const start = state === 'secure' ? '0c000000' : '08000000';
    await wait('G5 ' + state, () => js(`const banks = [...document.querySelectorAll('[data-target-dialog] button')]
      .filter(b => b.innerText.includes('STM32G5[34]xx.xldr') && !b.disabled);
      return banks.length === 1 && banks[0].innerText.includes(arguments[0]);`, '0x' + start));
    assert(await click('STM32G5[34]xx.xldr'));
    const id = await selected('STM32G534C8T3');
    assert(id.includes(':1:' + state + ':flash-' + start.slice(1) + ':'));
    g5.push(id);
  }
  console.log('PASS STM32G5 TrustZone Flash alias selection');
  const reviewed = [];
  for (const [part, algorithm] of [
    ['EFM32G200F16', 'EFM32.FLM'],
    ['LPC1101LVUK', 'LPC1xxx_32.FLM'],
    ['MK10DN512xxx10', 'MK_P512.FLM'],
    ['BGM13P22F512GA', 'GECKOS1.FLM'],
    ['ADuCM410', 'ADuCM410.FLM'],
  ]) {
    await open();
    await search(part);
    if (part === 'ADuCM410') await security('disabled');
    await wait(part, () => click(part));
    const id = await selected(part);
    assert(id.endsWith(':0:disabled:flash-0:' + algorithm), id);
    reviewed.push(id);
  }
  console.log('PASS reviewed DFP batches and shared algorithms');
  const boardIds = [];
  async function boardList() {
    await wait('board selector', () => js(`const b=document.querySelector('[data-target-model]');
      if (!b || b.disabled) return false; b.click();return true;`));
    await wait('585 boards', () => js(`const b=[...document.querySelectorAll('[data-target-dialog] button')]
      .find(b=>/^(开发板|Board).*585/.test(b.innerText)); b?.click();return !!b;`));
    await wait('board vendors', () => js('return document.querySelectorAll("[data-target-col=vendor] button").length===14'));
  }
  async function board(name, core, expected) {
    await boardList();
    await js(`const el=document.querySelector('[data-target-search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,arguments[0]);
      el.dispatchEvent(new Event('input',{bubbles:true}));`,name);
    const selector = '[data-target-board="'+name+'"]'+(core ? '[data-board-core="'+core+'"]' : '');
    await wait(name, () => js('const b=document.querySelector(arguments[0]);b?.click();return !!b',selector));
    await wait(expected, () => js('return document.querySelector("[data-board-details]")?.innerText.includes(arguments[0])',expected));
    await js('document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))',selector);
  }
  for (const [name, core, expected, suffix] of [
    ['STM32H747I-DISCO','CM4','AP3',/:CM4:3:disabled:board-/],
    ['STM32H747I-DISCO','CM7','AP0',/:CM7:0:disabled:board-/],
    ['AT-START-F415','','AP0',/AT32F415RCT7-7.*:flash-8000000:AT32F415_256\.FLM$/],
    ['AT-START-F421','','AP0',/AT32F421C8T7.*:flash-8000000:AT32F421_64\.FLM$/],
    ['FRDM-KL25Z','','AP0',/MKL25Z128xxx4.*:flash-0:Main%20Flash$/],
    ['Blue Pill F103C8','','AP0',/STM32F103C8.*:flash-8000000:/],
    ['GD32450Z-EVAL','','3 MiB',/GD32F450ZK.*:flash-8000000:Main%20Flash$/],
    ['MIMXRT1060-EVKB','','8 MiB',/:MIMXRT106x_QSPI_4KB_SEC$/],
    ['MIMXRT1060-EVKC','','16 MiB',/:MIMXRT106x_16MB_QSPI_4KB_SEC$/],
  ]) {
    await board(name, core, expected);
    const id = await selected(name);
    assert(id.includes(':board-'+encodeURIComponent(name)+':'));
    assert.match(id,suffix);
    boardIds.push(id);
  }
  await reload();
  await delay(650);
  assert.equal(await selected('MIMXRT1060-EVKC'),boardIds.at(-1));
  await boardList();
  await wait('restored EVKC', () => js(`return !!document.querySelector('[data-target-board="MIMXRT1060-EVKC"][aria-pressed=true]')
    && document.querySelector('[data-board-details]')?.innerText.includes('16 MiB')`));
  await js('document.querySelector("[data-target-dialog] header button").click()');
  await board('LPCXpresso55S69','','AP0');
  await security('disabled');
  await wait('choose LPC55S69 CPU0', () => click('LPC55S69JBD100'));
  const lpc = await selected('LPCXpresso55S69');
  const saved = await js(`return JSON.parse(localStorage.getItem('probex-cortex-pack-targets'))
    .find(d=>d.id===arguments[0])`,lpc);
  assert.equal(saved.device.processor,'cm33_core0');
  assert.equal(saved.flashBank.name,'LPC55XX_640.FLM');
  assert.deepEqual(saved.cores.map(c=>c[0]),[0,1]);
  assert.match(saved.cores[1][1],/cm33_core1.*Debug only/);
  boardIds.push(lpc);
  console.log('PASS LPCXpresso55S69 CPU0 Flash and CPU1 debug-only profile');
  await board('GD32W515P-EVAL','','SiP Flash');
  await security('secure');
  await wait('choose board security', () => click('GD32W515PIQ6'));
  await wait('board secure view', async () => (await available())[0] === 'SiP Flash (TrustZone Secure)');
  await click('SiP Flash (TrustZone Secure)');
  const secureBoard = await selected('GD32W515P-EVAL');
  assert.match(secureBoard,/:secure:board-GD32W515P-EVAL:.*:flash-c000000:/);
  boardIds.push(secureBoard);
  console.log('PASS board variants, AP, TrustZone, revision-specific NOR and reload');
  return [...boardIds,h7p,dual,automatic,bank,tz,nonSecure,...g5,...reviewed];
}

async function replay({js}) {
  const dir = await mkdtemp(join(tmpdir(), 'insight-cortex-'));
  try {
    await replayInDir(js, dir);
  } finally {
    await rm(dir, { recursive: true });
  }
}

async function replayInDir(js, dir) {
  const binary = (await readdir('dist/assets')).find(name=>/^webCortexWorker-.*\.js$/.test(name));
  assert(binary, 'Build the WebUI first');
  execFileSync('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--lib',
    'bundled_flash_uses_exact_core_and_ap'], {env: {...process.env, PROBEX_CORTEX_REPLAY_DIR:dir}});
  execFileSync('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--lib',
    'scripted_lpc_lifecycle'], {env: {...process.env, PROBEX_CORTEX_REPLAY_DIR:dir}});
  const native = await readFile(join(dir,'catalog.json'),'utf8');
  const run = async (request,frames) => js(`
    const [source,request,frames]=arguments;
    return (async()=>{
      const module=await WebAssembly.compileStreaming(fetch('/probex-cortex.wasm'));
      const w=new Worker(source,{type:'module'});
      try {
        return await new Promise((resolve,reject)=>{
          let i=0, verified=false;
          const queue=Array.isArray(request)?request.slice():[request];
          const values=[];
          const next=()=>w.postMessage({kind:'start',module,request:queue.shift()});
          w.onerror=e=>reject(Error(e.message));
          w.onmessage=({data})=>{
            if(data.kind==='catalog')return resolve(JSON.stringify(data.devices));
            if(data.kind==='progress'){verified ||= data.value.stage==='Verify';return;}
            if(data.kind==='done'){
              values.push(data.value);
              if(!data.error && queue.length)return next();
              return resolve({count:i,verified,error:data.error,values});
            }
            if(data.kind!=='exchange')return reject(Error(data.kind));
            const {tunnel,opcode,body,timeout}=data.frame;
            const ref=frames[i++];
            if(!ref || ref[0]!==tunnel || ref[1]!==opcode || ref[3]!==timeout ||
               body.length!==ref[2].length || body.some((v,n)=>v!==ref[2][n])){
              return resolve({error:'Wire mismatch on request '+i+' ('+tunnel+'/'+opcode+')'});
            }
            w.postMessage({kind:'reply',value:Uint8Array.of(ref[4],...ref[5])});
          };
          next();
        });
      }finally{w.terminate()}
    })().catch(e=>({error:String(e)}));`, '/assets/'+binary, request, frames);
  const web=await run(null,[]);
  assert.equal(typeof web,'string',web?.error);
  assert(web===native,'Native and Wasm catalogs differ');
  console.log('PASS identical native and browser catalog metadata');
  const trace=JSON.parse(await readFile(join(dir,'lifecycle.json'),'utf8'));
  const lifecycle=await run(trace.commands,trace.frames);
  assert(!lifecycle.error,lifecycle.error);
  assert.equal(lifecycle.count,trace.frames.length);
  assert.deepEqual(lifecycle.values,[0x2ba01477,0x100,0,0,0,0x2ba01477,0,0x2ba01477,0]);
  console.log('PASS native and browser LPC55S69 CPU0 reset, CPU1 attach, reconnect and release',lifecycle.count);
  for (const part of ['GD32F303RC','STM32F407VG']) {
    const {request,frames} = JSON.parse(await readFile(join(dir,part+'.json'),'utf8'));
    request.sessionId=0;
    const result=await run(request,frames);
    assert(!result.error,result.error);
    assert.equal(result.count,frames.length);
    assert(result.verified);
    console.log('PASS native and browser Flash exchanges including verification and cleanup',part,frames.length);
    const invalid=await run({...request,ap:9},[]);
    assert.match(invalid.error,/absent from the selected catalog/);
    assert.equal(invalid.count,0);
    console.log('PASS invalid AP rejected before I/O');
  }
}

let baseline;
for(const driver of [desktop,chrome]) {
  const ui = await driver();
  try {
    console.log(driver.name);
    const ids = await check(ui);
    if(baseline) assert.deepEqual(ids,baseline);
    else baseline=ids;
    if (driver===chrome) await replay(ui);
  } finally { await ui.close(); }
}
