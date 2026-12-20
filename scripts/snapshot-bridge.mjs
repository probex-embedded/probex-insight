// SPDX-License-Identifier: BSD-3-Clause
// Local read-only adapter. Each GDB client sees a single immutable RV32 stop.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { preview } from 'vite';

const host = '127.0.0.1';
const key = randomBytes(32).toString('hex');
const port = 4173;
const origin = 'http://' + host + ':' + port;
let latest;
let received = 0;
const current = () => Date.now() - received < 2000 ? latest : null;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

async function publish(req, res) {
  if (req.method !== 'POST' || req.headers.origin !== origin || req.headers.host !== host + ':' + port ||
      req.headers.authorization !== 'Bearer ' + key) return res.writeHead(403).end();
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 20000) throw Error();
    }
    const data = JSON.parse(body);
    if (data !== null && !(typeof data.target === 'string' && data.target.length < 128 &&
        Array.isArray(data.registers) && data.registers.length === 33 && data.registers.every(u32) &&
        u32(data.address) && Array.isArray(data.memory) && data.memory.length <= 4096 &&
        data.memory.every(b => u32(b) && b <= 255))) throw Error();
    latest = data;
    received = Date.now();
    res.writeHead(204).end();
  } catch { res.writeHead(400).end(); }
}

await preview({configFile: false, logLevel: 'silent', preview: {host, port, strictPort: true, cors: false},
  plugins: [{name: 'probex-stop', configurePreviewServer(server) {
    server.middlewares.use('/__probex_stop', publish);
  }}]});
console.error('Open the pairing link locally:', origin + '/#snapshot=' + key);

function rsp(command, stop) {
  if (command.startsWith('qSupported')) return 'PacketSize=1000';
  if (command === '?') return 'S05';
  if (command === 'qC') return 'QC1';
  if (command === 'qfThreadInfo') return 'm1';
  if (command === 'qsThreadInfo') return 'l';
  if (command === 'qAttached') return '1';
  if (/^(H[gc](-1|0|1)|T1|D)$/.test(command)) return 'OK';
  if (command === 'g') {
    const bytes = Buffer.alloc(132);
    stop.registers.forEach((n, i) => bytes.writeUInt32LE(n, 4*i));
    return bytes.toString('hex');
  }
  const span = /^m([\da-f]+),([\da-f]+)$/i.exec(command);
  if (span) {
    const offset = parseInt(span[1], 16) - stop.address;
    const len = parseInt(span[2], 16);
    if (offset < 0 || len > 2048 || offset + len > stop.memory.length) return 'E01';
    return Buffer.from(stop.memory.slice(offset, offset + len)).toString('hex');
  }
  if (/^(?:[GPMXcsCSZz]|vCont;|vFlash)/.test(command)) return 'E01';
  return '';
}
const checksum = text => [...Buffer.from(text, 'latin1')].reduce((sum,b) => (sum+b)&255,0).toString(16).padStart(2,'0');
if (process.argv.includes('--gdb')) {
  const server = createServer(socket => {
    const stop = current();
    if (!stop) return socket.end();
    let buffer = '';
    socket.on('error', () => socket.destroy());
    socket.setTimeout(60000, () => socket.destroy());
    socket.on('data', bytes => {
      buffer += bytes.toString('latin1');
      if (buffer.length > 16384) return socket.destroy();
      while (buffer.length) {
        if (buffer[0] !== '$') { buffer = buffer.slice(1); continue; }
        const end = buffer.indexOf('#');
        if (end < 0 || buffer.length < end + 3) return;
        const body = buffer.slice(1, end);
        const sum = buffer.slice(end + 1, end + 3);
        buffer = buffer.slice(end + 3);
        if (checksum(body) !== sum) { socket.write('-'); continue; }
        const reply = rsp(body, stop);
        socket.write('+$' + reply + '#' + checksum(reply));
        if (body === 'D') return socket.end();
      }
    });
  });
  server.listen(0, host, () => console.error('Read-only GDB snapshot:', host + ':' + server.address().port));
}

// MCP stdio. Do not emit non-protocol output on stdout.
const tools = ['insight_session','insight_snapshot'].map(name => ({
  name, description: 'Read the latest paused WebUSB RV32 ' + name.slice(8),
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
}));
createInterface({input: process.stdin}).on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || request.jsonrpc !== '2.0' || request.id === undefined) return;
  const {id, method, params} = request;
  const response = {jsonrpc: '2.0', id};
  if (method === 'initialize') response.result = {
    protocolVersion: '2025-03-26', capabilities: {tools:{}}, serverInfo: {name:'probex-web-snapshot', version:'1.0.0'},
  };
  else if (method === 'ping') response.result = {};
  else if (method === 'tools/list') response.result = {tools};
  else if (method === 'tools/call' && tools.some(t => t.name === params?.name)) {
    const stop = current();
    const value = params.name === 'insight_session' ? {readOnly:true, paused:!!stop, target:stop?.target} : stop;
    response.result = {isError:!value, content:[{type:'text',text:value ? JSON.stringify(value) : 'No recent paused WebUSB snapshot'}]};
  } else response.error = {code:-32601,message:'Method or tool not found'};
  console.log(JSON.stringify(response));
});
