// SPDX-License-Identifier: BSD-3-Clause
// ADIv6 DPv3 discovery. All addresses here except SCB.CPUID are in the
// debug component address space, independent of target memory and APSEL.
type Transfer = (flags: number, value?: number) => Promise<number>;
export class DapFault extends Error {}
export class DapRestoreError extends Error {}

const SELECT = 8, RDBUFF = 14, DP_READ = 2, AP_READ = 3, AP_WRITE = 1;
const CSW = 0, TAR = 4, TAR_HIGH = 8, DRW = 12;
const PAGE = 4096, WORD = 2;
const maxComponents = 64, maxEntries = 256, maxDepth = 8;

async function restore(action: () => Promise<unknown>) {
  try {
    await action();
  } catch {
    throw new DapRestoreError();
  }
}

export async function discoverAdiV6(transfer: Transfer, jtag: boolean): Promise<number | undefined> {
  const select = (value: number) => transfer(SELECT, value);
  const readDp = async (bank: number) => {
    await select(bank);
    return transfer(DP_READ);
  };
  let high: number | undefined;
  const selectHigh = async (value: number) => {
    await select(5);
    high = value;
    await transfer(4, value);
  };
  let selected = -1;
  const selectBank = async (address: number) => {
    const bank = address - address % 16;
    if (selected === bank) return;
    const upper = Math.floor(bank / 2 ** 32);
    if (high !== undefined && high !== upper) await selectHigh(upper);
    await select(bank >>> 0);
    selected = bank;
  };
  const read = async (offset: number) => {
    const result = await transfer(AP_READ | offset);
    // The JTAG adapter completes AP reads internally. SWD posts the result.
    return jtag ? result : transfer(RDBUFF);
  };
  const component = async (address: number) => {
    await selectBank(address);
    return read(address % 16);
  };

  const readCore = async (base: number) => {
    const idr = await component(base + 0xdfc);
    // Class 8 is MEM-AP. Exclude APB debug buses and non-memory APs.
    if (((idr >>> 13) & 15) !== 8 || ![1, 4, 5, 7, 8].includes(idr & 15)) return;
    const large = (await component(base + 0xdf4) & 2) !== 0;
    await selectBank(base + 0xd00);
    const csw = await read(CSW);
    if (!(csw & 0x40)) return; // DeviceEn
    const tar = await read(TAR);
    const upper = large ? await read(TAR_HIGH) : 0;
    const word = ((csw & ~0x37) | WORD) >>> 0;
    const write = (offset: number, value: number) => transfer(AP_WRITE | offset, value);
    const putBack = (offset: number, value: number) => restore(async () => {
      await write(offset, value);
      if (await read(offset) !== value) throw Error('MEM-AP readback mismatch');
    });
    try {
      if (word !== csw) {
        await write(CSW, word);
        if ((await read(CSW) & 0x37) !== WORD) return;
      }
      if (upper) {
        await write(TAR_HIGH, 0);
        if (await read(TAR_HIGH) !== 0) return;
      }
      await write(TAR, 0xe000_ed00);
      const cpuid = await read(DRW);
      // Reject empty reads and non-M-profile data from system buses.
      if ((cpuid >>> 24) && (cpuid >>> 24) !== 255 && [12, 15].includes((cpuid >>> 16) & 15) &&
          ((cpuid >>> 4) & 0xfff)) return cpuid;
    } catch (error) {
      if (!(error instanceof DapFault)) throw error;
      await transfer(0, 0x1e); // Clear sticky faults before restoring the AP.
    } finally {
      try {
        await putBack(TAR, tar);
      } finally {
        try {
          if (upper) await putBack(TAR_HIGH, upper);
        } finally {
          if (word !== csw) await putBack(CSW, csw);
        }
      }
    }
  };

  const seen = new Set<number>();
  let remaining = maxEntries;
  let limit = 0;
  const visit = async (base: number, depth: number): Promise<number | undefined> => {
    if (depth >= maxDepth || base < 0 || base >= limit || seen.has(base) || seen.size >= maxComponents) return;
    seen.add(base);
    try {
      const reg = (offset: number) => component(base + offset);
      const cid1 = await reg(0xff4);
      const kind = (cid1 >>> 4) & 15;
      if ((kind !== 1 && kind !== 9) || (cid1 & 15) || (await reg(0xff0) & 255) !== 13 ||
          (await reg(0xff8) & 255) !== 5 || (await reg(0xffc) & 255) !== 0xb1) return;
      let wide = false;
      if (kind === 9) {
        const arch = await reg(0xfbc);
        // DEVARCH.ARCHITECT must be Arm and PRESENT must be set.
        if ((arch >>> 20) !== 0x477) return;
        if ((arch & 0xffff) === 0x0a17) return await readCore(base);
        if ((arch & 0xffff) !== 0x0af7) return;
        const format = await reg(0xfc8) & 15;
        if (format > 1) return;
        wide = format === 1;
      }
      if (depth + 1 >= maxDepth) return;
      for (let i = 0; remaining > 0 && seen.size < maxComponents; i += wide ? 8 : 4) {
        remaining--;
        const low = await reg(i);
        if (!low || (kind === 9 && !(low & 3))) break;
        if ((low & 3) !== 3) continue;
        const offset = wide
          ? (await reg(i + 4) | 0) * 2 ** 32 + ((low & ~0xfff) >>> 0)
          : low & ~0xfff;
        if (!Number.isSafeInteger(offset)) continue;
        const cpuid = await visit(base + offset, depth + 1);
        if (cpuid) return cpuid;
      }
    } catch (error) {
      if (!(error instanceof DapFault)) throw error;
      await transfer(0, 0x1e);
      selected = -1;
    }
  };

  try {
    const bits = await readDp(1) & 0x7f;
    if (![12, 20, 32, 40, 48, 52].includes(bits)) return;
    limit = 2 ** bits;
    const low = await readDp(2);
    if (!(low & 1)) return;
    const upper = bits > 32 ? await readDp(3) : 0;
    const root = upper * 2 ** 32 + (low - low % PAGE);
    if (root >= limit) return;
    if (bits > 32) await selectHigh(upper);
    return await visit(root, 0);
  } finally {
    try {
      if (high) await restore(() => selectHigh(0));
    } finally {
      await restore(() => select(0));
    }
  }
}
