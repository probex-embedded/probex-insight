// SPDX-License-Identifier: BSD-3-Clause
// SEGGER SystemView stream: ten zero sync bytes, compact events 0..23,
// length-prefixed events >=24, each followed by an unsigned time delta.
export interface Packet {
  id: number;
  args: number[];
  text: string;
  delta: number;
  payload: string;
}
const partial = Symbol();
const fields = [0, 1, 1, 0, 1, 0, 1, 2, 1, 2, 0, 0, 1, 2, 0, 1, 1, 0, 0, 1, 0, 4, 2, 2];
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
export class SystemViewDecoder {
  private tail = new Uint8Array();
  private synced = false;
  feed(bytes: Uint8Array, receive: (packet: Packet) => void) {
    const data = new Uint8Array(this.tail.length + bytes.length);
    data.set(this.tail);
    data.set(bytes, this.tail.length);
    let pos = 0;
    const byte = () => {
      if (pos >= data.length) throw partial;
      return data[pos++]!;
    };
    function uint() {
      let n = 0;
      for (let shift = 0; shift <= 28; shift += 7) {
        const b = byte();
        n += (b & 127) * 2 ** shift;
        if (b < 128 && n <= 0xffffffff) return n;
      }
      throw Error('SystemView 数值编码无效');
    }
    while (pos < data.length) {
      if (!this.synced) {
        if (data.length - pos < 10) break;
        if (!data.subarray(pos, pos + 10).every((b) => b === 0)) {
          pos++;
          continue;
        }
        pos += 10;
        this.synced = true;
        continue;
      }
      const start = pos;
      try {
        if (data[pos] === 0) {
          if (data.length - pos < 10) throw partial;
          if (data.subarray(pos, pos + 10).every((b) => b === 0)) {
            pos += 10;
            continue;
          }
        }
        const id = uint(),
          args: number[] = [];
        let text = '',
          begin = pos;
        if (id < 24) {
          for (let i = 0; i < fields[id]!; i++) args.push(uint());
          if (id === 9 || id === 14 || id === 22) {
            let len = byte();
            if (len === 255) len = byte() * 256 + byte();
            if (pos + len > data.length) throw partial;
            text = new TextDecoder().decode(data.subarray(pos, pos + len));
            pos += len;
          }
        } else {
          const len = uint();
          if (len > 65535) throw Error('SystemView 事件过长');
          begin = pos;
          const end = pos + len;
          if (end > data.length) throw partial;
          if (id === 24) for (let i = 0; i < 4; i++) args.push(uint());
          if (id === 29) args.push(uint());
          if (pos > end) throw Error('SystemView 事件长度错误');
          pos = end;
        }
        let payload = '';
        for (let i = begin; i < pos; i++) payload += hex[data[i]!];
        receive({ id, args, text, delta: uint(), payload });
      } catch (e) {
        if (e !== partial) throw e;
        pos = start;
        break;
      }
    }
    this.tail = data.slice(pos);
  }
  get incomplete() {
    return this.tail.length;
  }
}
