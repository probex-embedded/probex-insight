// SPDX-License-Identifier: BSD-3-Clause
import {spawn} from 'node:child_process';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import test from 'node:test';

test('paired snapshot is available to MCP and a read-only GDB client', {timeout: 12000}, async t => {
  const child = spawn(process.execPath, ['scripts/snapshot-bridge.mjs', '--gdb']);
  t.after(() => { child.kill(); });
  const lines = stream => createInterface({input: stream})[Symbol.asyncIterator]();
  const log = lines(child.stderr);
  const output = lines(child.stdout);
  const url = new URL((await log.next()).value.split(' ').at(-1));
  const port = Number((await log.next()).value.split(':').at(-1));
  const publish = async body => {
    const response = await fetch(url.origin + '/__probex_stop', {
      method: 'POST', headers: {Origin: url.origin, Authorization: 'Bearer ' + url.hash.split('=')[1]},
      body: JSON.stringify(body),
    });
    return response.status;
  };
  const snapshot = async () => {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name:'insight_snapshot'}}) + '\n');
    return JSON.parse((await output.next()).value).result;
  };
  assert.equal((await snapshot()).isError, true);
  const data = {target:'hpm5100evk', registers: Array(33).fill(0), address:4096, memory:[1,2,3,4]};
  assert.equal(await publish({...data, registers: []}), 400);
  assert.equal(await publish(data), 204);
  assert.deepEqual(JSON.parse((await snapshot()).content[0].text), data);
  const socket = createConnection(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const command = async body => {
    const checksum = [...Buffer.from(body)].reduce((a,b) => (a+b)&255,0).toString(16).padStart(2,'0');
    socket.write('$' + body + '#' + checksum);
    let packet = '';
    while (!/#[a-f0-9]{2}$/.test(packet)) packet += (await once(socket,'data'))[0].toString();
    return packet.slice(2,-3);
  };
  assert.equal(await command('m1000,4'), '01020304');
  assert.equal(await command('m1003,2'), 'E01');
  assert.equal(await command('M1000,1:FF'), 'E01');
  assert.equal(await command('s'), 'E01');
  assert.equal(await publish(null), 204);
  assert.equal((await snapshot()).isError, true);
  assert.equal(await command('m1000,4'), '01020304');
});
