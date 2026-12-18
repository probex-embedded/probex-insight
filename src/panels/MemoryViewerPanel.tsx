// SPDX-License-Identifier: BSD-3-Clause
import { isPopoutWindow, readPopoutRam } from '../services/windowSync';
import { useWorkspaceText } from '../i18n';
import React, { useEffect, useMemo, useState } from 'react';
import { Camera, Download, RefreshCw, Search, X } from 'lucide-react';
import { Button, Input, SegmentedControl, VirtualList } from '../ui';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import { ramPageSize } from '../engine/inspection';
import { inspectRam, requestHardwareMemoryPage, writeBytes } from '../controllers';
import { formatU16, formatWord32, MemoryWordFormat } from './MemoryFormatters';

const VIRTUAL_ROW_COUNT = 2048; // 32 KB continuous virtual scroll window from base address

interface MemoryViewerPanelProps {
  initialBaseAddr?: number;
  followGlobalFocus?: boolean;
  onAddressChange?: (address: number) => void;
}

export const MemoryViewerPanel: React.FC<MemoryViewerPanelProps> = ({
  initialBaseAddr,
  followGlobalFocus = true, onAddressChange,
}) => {
  const tr = useWorkspaceText();
  const density = useUiStore((s) => s.density);
  const elf = useFirmwareStore((s) => s.elf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const probexSession = useSessionStore((s) => s.probexSession);

  const status = useDebugStore((s) => s.status);
  const regions = useDebugStore(s => s.snapshot.memoryRegions);
  const hardwareMemorySlice = useDebugStore((s) => s.hardwareMemorySlice);
  const memoryRevision = useDebugStore(s => s.memoryRevision);
  const memoryFocusAddr = useDebugStore((s) => s.memoryFocusAddr);

  const isCompact = density === 'compact';
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (isPopoutWindow() || telemetryBus.probexClient?.isConnected())
  );
  const isHalted = hardwareAttachedNow && !offlineCrashDump && status === 'halted';
  const canEdit = isHalted && !isPopoutWindow();

  const chip = useSessionStore(s => s.selectedChipId);
  const cycle = useDebugStore(s => followGlobalFocus ? null : s.snapshot.cycle);
  const [localPage, setLocalPage] = useState<typeof hardwareMemorySlice>(null);
  const memoryRegions = useMemo(() => {
    if (offlineCrashDump) return offlineCrashDump.memoryRegions;
    if (!followGlobalFocus) return localPage && isHalted ? [localPage, ...regions] : regions;
    if (!hardwareMemorySlice) return regions;
    return [hardwareMemorySlice, ...regions];
  }, [offlineCrashDump, hardwareMemorySlice, regions, localPage, isHalted, followGlobalFocus]);

  const defaultBase =
    initialBaseAddr ??
    memoryRegions.find((r) => r.name === 'SRAM')?.baseAddr ??
    (elf.header.architecture === 'RISCV_RV32' ? 0x80000000 : 0x20000000);

  const [baseAddr, setBaseAddr] = useState<number>((defaultBase & ~0xf) >>> 0);
  const [focus, setFocus] = useState(initialBaseAddr ?? defaultBase);
  const [locationKey, relocate] = React.useReducer(n => n + 1, 0);
  const [addrInput, setAddrInput] = useState('');
  const [format, setFormat] = useState<MemoryWordFormat>('u8');
  const [littleEndian, setLittleEndian] = useState(true);
  const [editingByteAddr, setEditingByteAddr] = useState<number | null>(null);
  const [byteDraft, setByteDraft] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [searchHits, setSearchHits] = useState<Set<number>>(new Set());
  const [searchMsg, setSearchMsg] = useState<string | null>(null);
  const [diffBaseline, setDiffBaseline] = useState<Map<number, number> | null>(null);

  const locate = (address: number) => {
    setBaseAddr((address & ~0xf) >>> 0);
    setEditingByteAddr(null);
    setFocus(address);
    if (!followGlobalFocus) onAddressChange?.(address);
    relocate();
  };
  useEffect(() => {
    if (followGlobalFocus && memoryFocusAddr !== null) locate(memoryFocusAddr);
  }, [followGlobalFocus, memoryFocusAddr, memoryRevision]);

  useEffect(() => {
    if (!canEdit) setEditingByteAddr(null);
  }, [canEdit]);
  // Auxiliary memory panes have independent addresses and never steal the main focus.
  const [refresh, reread] = React.useReducer(n => n + 1, 0);
  useEffect(() => {
    if (followGlobalFocus) return;
    setLocalPage(null);
    if (!isHalted) return;
    const length = ramPageSize(chip, baseAddr);
    if (!length) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const read = isPopoutWindow() ? readPopoutRam : inspectRam;
      void read(baseAddr, length).then(data => {
        if (!cancelled && data) setLocalPage({ baseAddr, name: 'RAM', data, writable: true });
      }).catch(err => { if (!cancelled) useUiStore.getState().setErrorBanner(String(err)); });
    }, 50);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [followGlobalFocus, isHalted, focus, baseAddr, chip, cycle, refresh]);
  const go = (address: number) => {
    locate(address);
    if (isHalted && followGlobalFocus) requestHardwareMemoryPage(address, false);
  };
  const mark = (addr: number, size: number) => addr <= focus && focus < addr + size
    ? 'ring-1 ring-inset ring-oz-accent bg-oz-accent-soft' : '';

  const readByteAt = useMemo(() => {
    return (addr: number): { val: number; writable: boolean; valid: boolean } => {
      const u = addr >>> 0;
      for (const reg of memoryRegions) {
        const off = u - (reg.baseAddr >>> 0);
        if (off >= 0 && off < reg.data.length) {
          return { val: reg.data[off]!, writable: reg.writable, valid: true };
        }
      }
      return { val: 0, writable: false, valid: false };
    };
  }, [memoryRegions]);

  const rowIndices = useMemo(
    () => Array.from({ length: Math.min(VIRTUAL_ROW_COUNT, (0x100000000 - baseAddr) / 16) }, (_, i) => i),
    [baseAddr]
  );

  const handleJump = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = addrInput.trim().replace(/^0x/i, '');
    const parsed = parseInt(cleaned, 16);
    if (/^[0-9a-f]{1,8}$/i.test(cleaned)) {
      go(parsed);
      setAddrInput('');
    }
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchInput.trim();
    if (!q) {
      setSearchHits(new Set());
      setSearchMsg(null);
      return;
    }
    const hexTokens = q.split(/\s+/).filter(Boolean);
    const isHexPattern = hexTokens.length > 0 && hexTokens.every((t) => /^[0-9a-fA-F]{2}$/.test(t));
    const needle = isHexPattern
      ? hexTokens.map((t) => parseInt(t, 16))
      : Array.from(q).map((ch) => ch.charCodeAt(0) & 0xff);

    const hits = new Set<number>();
    let firstHitAddr: number | null = null;
    for (const reg of memoryRegions) {
      const data = reg.data;
      for (let i = 0; i <= data.length - needle.length; i++) {
        let match = true;
        for (let j = 0; j < needle.length; j++) {
          if (data[i + j] !== needle[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          const hitBase = (reg.baseAddr + i) >>> 0;
          if (firstHitAddr === null) firstHitAddr = hitBase;
          for (let j = 0; j < needle.length; j++) hits.add((hitBase + j) >>> 0);
        }
      }
    }
    setSearchHits(hits);
    if (firstHitAddr !== null) {
      locate(firstHitAddr);
      setSearchMsg(`${tr('命中')} ${Math.floor(hits.size / needle.length)} ${tr('处')}`.trim());
    } else {
      setSearchMsg(tr('无匹配'));
    }
  };

  // Never turn unread target bytes into zeros in a binary dump.
  const page = useMemo(() => {
    const bytes = new Uint8Array(Math.min(4096, 0x100000000 - baseAddr));
    for (let i = 0; i < bytes.length; i++) {
      const cell = readByteAt(baseAddr + i);
      if (!cell.valid) return bytes.slice(0, i);
      bytes[i] = cell.val;
    }
    return bytes;
  }, [baseAddr, readByteAt]);

  const captureBaseline = () => {
    const map = new Map<number, number>();
    page.forEach((value, i) => map.set(baseAddr + i, value));
    setDiffBaseline(map);
  };

  const exportBin = () => {
    if (!page.length) return;
    const blob = new Blob([page], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mem_0x${baseAddr.toString(16).padStart(8, '0')}_${page.length}B.bin`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const rowH = isCompact ? 20 : 24;

  return (
    <div className="h-full w-full flex flex-col min-h-0 bg-oz-canvas font-mono">
      {/* Toolbar */}
      <div className="px-2.5 py-1.5 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto py-0.5 whitespace-nowrap [&>*]:shrink-0">
          <form onSubmit={handleJump} className="flex items-center gap-1">
            <Input
              size="xs"
              value={addrInput}
              onChange={(e) => setAddrInput(e.target.value)}
              placeholder={`0x${focus.toString(16).padStart(8, '0')}`}
              className="w-28"
            />
          </form>

          <form onSubmit={handleSearch} className="flex items-center gap-1">
            <Input
              size="xs"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={tr('搜 Hex/ASCII...')}
              title={tr('支持 ASCII 或空格分隔的十六进制字节序列 (如 DE AD BE EF)')}
              className="w-28"
            />
            <Button type="submit" size="xs" variant="secondary">
              <Search className="w-3 h-3" />
            </Button>
          </form>
          {elf.sections
            .filter((s) => s.region !== 'META' && s.size > 0)
            .slice(0, 4)
            .map((sec) => (
              <Button
                key={sec.name}
                size="xs"
                variant="secondary"
                mono
                onClick={() => go(sec.addr)}
              >
                {sec.name}
              </Button>
            ))}

          {searchMsg && <span className="text-[10px] text-oz-accent-text">{searchMsg}</span>}
        </div>

        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto py-0.5 whitespace-nowrap [&>*]:shrink-0">
          <SegmentedControl<MemoryWordFormat>
            value={format}
            onChange={setFormat}
            options={[
              { id: 'u8', label: '8b' },
              { id: 'u16', label: '16b' },
              { id: 'u32', label: '32b' },
              { id: 'f32', label: 'F32' },
            ]}
          />
          {format !== 'u8' && (
            <Button
              size="xs"
              variant="secondary"
              mono
              onClick={() => setLittleEndian((v) => !v)}
              title={tr('切换字节序 (Little-Endian / Big-Endian)')}
            >
              {littleEndian ? 'LE' : 'BE'}
            </Button>
          )}
          {hardwareAttachedNow && (
            <Button
              size="xs"
              variant="accent"
              disabled={!isHalted || (!followGlobalFocus && !ramPageSize(chip, baseAddr))}
              onClick={() => followGlobalFocus ? requestHardwareMemoryPage(focus) : reread()}
              title={tr('从目标芯片实时拉取当前页内存')}
            >
              <RefreshCw className="w-3 h-3" />
              {tr('读取')}
            </Button>
          )}
          <Button
            size="xs"
            variant="secondary"
            active={diffBaseline !== null}
            onClick={diffBaseline ? () => setDiffBaseline(null) : captureBaseline}
            disabled={!diffBaseline && !page.length}
            title={diffBaseline ? tr('清除内存变更对比基准') : `${tr('捕获当前')} ${page.length} B ${tr('内存快照作为 Diff 基准')}`}
          >
            {diffBaseline ? <X className="w-3 h-3" /> : <Camera className="w-3 h-3" />}
            {diffBaseline ? tr('清基准') : 'Diff'}
          </Button>
          <Button size="xs" variant="secondary" onClick={exportBin} disabled={!page.length} title={`${tr('导出')} ${page.length} B ${tr('二进制镜像 (.bin)')}`}>
            <Download className="w-3 h-3" />
          </Button>
        </div>
      </div>

      {/* Keep header and rows on the same horizontal scroll axis. */}
      <div className="flex-1 min-h-0 overflow-x-auto">
        <div className="h-full min-w-[608px] flex flex-col whitespace-nowrap">
          {/* Column Header */}
          <div data-memory-header className="overflow-y-hidden [scrollbar-gutter:stable] px-3 py-1 bg-oz-surface-alt border-b border-oz-border grid grid-cols-[96px_1fr_144px] text-[10px] text-oz-faint shrink-0">
            <span>Address</span>
            {format === 'u8' ? (
              <div className="grid grid-cols-16 gap-0.5">
                {Array.from({ length: 16 }, (_, i) => (
                  <span key={i} className="text-center">
                    {i.toString(16).toUpperCase().padStart(2, '0')}
                  </span>
                ))}
              </div>
            ) : format === 'u16' ? (
              <div className="grid grid-cols-8 gap-1">
                {Array.from({ length: 8 }, (_, i) => (
                  <span key={i} className="text-center">
                    +{(i * 2).toString(16).toUpperCase().padStart(2, '0')}
                  </span>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2">
                {Array.from({ length: 4 }, (_, i) => (
                  <span key={i} className="text-center">
                    +{(i * 4).toString(16).toUpperCase().padStart(2, '0')}
                  </span>
                ))}
              </div>
            )}
            <span className="pl-3">ASCII</span>
          </div>

          {/* Continuous Virtualized 32KB Memory Viewport */}
          <VirtualList
            key={locationKey}
            items={rowIndices}
            rowHeight={rowH}
            className={`flex-1 min-h-0 [scrollbar-gutter:stable] px-3 ${isCompact ? 'text-[11px]' : 'text-xs'}`}
            renderRow={(rowIdx) => {
              const rowAddr = (baseAddr + rowIdx * 16) >>> 0;
              const bytes = Array.from({ length: 16 }, (_, colIdx) => {
                const addr = (rowAddr + colIdx) >>> 0;
                return { addr, ...readByteAt(addr) };
              });

              const asciiStr = bytes
                .map((b) => (b.valid && b.val >= 32 && b.val <= 126 ? String.fromCharCode(b.val) : '.'))
                .join('');

              return (
                <div className="h-full grid grid-cols-[96px_1fr_144px] items-center hover:bg-oz-surface tabular-nums">
                  <span className="text-oz-accent-text">
                    0x{rowAddr.toString(16).padStart(8, '0')}
                  </span>

                  {format === 'u8' ? (
                    <div className="grid grid-cols-16 gap-0.5">
                      {bytes.map((cell) => {
                        if (editingByteAddr === cell.addr) {
                          return (
                            <input
                              key={cell.addr}
                              autoFocus
                              maxLength={2}
                              value={byteDraft}
                              onChange={(e) => setByteDraft(e.target.value)}
                              title={tr('Enter 写入字节，Esc 取消')}
                              onBlur={() => setEditingByteAddr(null)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' && canEdit && cell.writable && /^[0-9a-f]{1,2}$/i.test(byteDraft)) {
                                  void writeBytes(cell.addr, Uint8Array.of(parseInt(byteDraft, 16)));
                                  setEditingByteAddr(null);
                                }
                                if (e.key === 'Escape') setEditingByteAddr(null);
                              }}
                              className="min-w-0 w-full text-center bg-oz-canvas text-oz-warning-text border border-oz-accent rounded text-xs"
                            />
                          );
                        }
                        const isHit = searchHits.has(cell.addr);
                        const isDiff =
                          diffBaseline !== null &&
                          cell.valid &&
                          diffBaseline.has(cell.addr) &&
                          diffBaseline.get(cell.addr) !== cell.val;
                        return (
                          <button
                            key={cell.addr}
                            type="button"
                            data-memory-address={cell.addr}
                            aria-current={focus === cell.addr ? 'location' : undefined}
                            disabled={!canEdit || !cell.writable}
                            title={
                              isDiff
                                ? `0x${cell.addr.toString(16)}: 0x${diffBaseline!.get(cell.addr)!.toString(16).padStart(2, '0')} → 0x${cell.val.toString(16).padStart(2, '0')}`
                                : cell.writable && canEdit
                                ? `0x${cell.addr.toString(16)} — ${tr('点击修改字节')}`
                                : `0x${cell.addr.toString(16)}`
                            }
                            onClick={() => {
                              if (!canEdit || !cell.writable) return;
                              setEditingByteAddr(cell.addr);
                              setByteDraft(cell.val.toString(16).padStart(2, '0'));
                            }}
                            className={`text-center rounded ${mark(cell.addr, 1)} ${
                              isHit
                                ? 'bg-oz-accent text-oz-on-accent font-semibold'
                                : isDiff
                                ? 'bg-oz-warning-soft text-oz-warning-text font-semibold'
                                : !cell.valid
                                ? 'text-oz-faint/40'
                                : cell.val === 0
                                ? 'text-oz-faint'
                                : 'text-oz-text'
                            } ${
                              canEdit && cell.writable
                                ? 'hover:bg-oz-accent-soft hover:text-oz-accent-text cursor-pointer'
                                : 'cursor-default'
                            }`}
                          >
                            {cell.valid ? cell.val.toString(16).padStart(2, '0') : '--'}
                          </button>
                        );
                      })}
                    </div>
                  ) : format === 'u16' ? (
                    <div className="grid grid-cols-8 gap-1">
                      {Array.from({ length: 8 }, (_, wIdx) => {
                        const b0 = bytes[wIdx * 2]!;
                        const b1 = bytes[wIdx * 2 + 1]!;
                        const valid = b0.valid && b1.valid;
                        const text = valid ? formatU16(b0.val, b1.val, littleEndian) : '----';
                        return (
                          <span
                            key={wIdx}
                            className={`text-center ${mark(b0.addr, 2)} ${
                              !valid
                                ? 'text-oz-faint/40'
                                : text === '0000'
                                ? 'text-oz-faint'
                                : 'text-oz-text'
                            }`}
                          >
                            {text}
                          </span>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-4 gap-2">
                      {Array.from({ length: 4 }, (_, wIdx) => {
                        const slice = bytes.slice(wIdx * 4, wIdx * 4 + 4);
                        const valid = slice.every((b) => b.valid);
                        if (!valid) {
                          return (
                            <span key={wIdx} className={`text-center text-oz-faint/40 ${mark(slice[0]!.addr, 4)}`}>
                              {format === 'f32' ? '—' : '--------'}
                            </span>
                          );
                        }
                        const text = formatWord32(
                          slice.map((b) => b.val),
                          format === 'f32' ? 'f32' : 'u32',
                          littleEndian
                        );
                        if (format === 'f32') {
                          return (
                            <span key={wIdx} className={`text-center text-oz-secondary truncate ${mark(slice[0]!.addr, 4)}`}>
                              {text}
                            </span>
                          );
                        }
                        return (
                          <span
                            key={wIdx}
                            className={`text-center ${mark(slice[0]!.addr, 4)} ${
                              text === '00000000' ? 'text-oz-faint' : 'text-oz-text'
                            }`}
                          >
                            {text}
                          </span>
                        );
                      })}
                    </div>
                  )}

                  <span className="pl-3 text-oz-muted tracking-wider truncate">{asciiStr}</span>
                </div>
              );
            }}
          />
        </div>
      </div>
    </div>
  );
};
