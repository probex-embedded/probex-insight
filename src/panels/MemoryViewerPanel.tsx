// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from '../components/useTargetEdit';
import { isPopoutWindow, readPopoutMemory } from '../services/windowSync';
import { useWorkspaceText } from '../i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { ArrowRight, Camera, Download, RefreshCw, Search, X } from 'lucide-react';
import { Button, Input, SegmentedControl, Select, StableLabel, VirtualList } from '../ui';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import { defaultRamAddress } from '../engine/inspection';
import { flashAtStop, memoryPageRead } from '../engine/memoryView';
import { readMemoryWindow, requestHardwareMemoryPage, writeBytes } from '../controllers';
import {
  computeVisibleMemoryPages,
  formatU16,
  formatWord32,
  MemoryWordFormat,
  parseMemoryAddressInput,
  readMemoryByte,
} from './MemoryFormatters';
import type { MemoryRegionSlice } from '../types/debugger';

const INITIAL_VIRTUAL_ROWS = 2048; // 32 KB initial window, grows automatically as user scrolls down
const ROW_GROW_CHUNK = 2048;
const MAX_CACHED_PAGES = 256; // 64 KB bounded page cache per panel
const NO_REGIONS: readonly MemoryRegionSlice[] = [];

const formatHexAddr = (addr: number) => `0x${(addr >>> 0).toString(16).padStart(8, '0')}`;
const readFailure = (label: string, address: number, reason: string) =>
  [label, formatHexAddr(address), reason.replace(/^Error: /, '')].filter(Boolean).join(' · ');
const defaultArchBase = (arch: string) => (arch === 'RISCV_RV32' ? 0x80000000 : 0x20000000);

type PageCache = Map<number, MemoryRegionSlice | null>;

function putCachedPage(cache: PageCache, pageAddr: number, slice: MemoryRegionSlice | null) {
  if (cache.size >= MAX_CACHED_PAGES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(pageAddr, slice);
}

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
  const waitingForStep = useDebugStore(s => s.waitingForStep);
  const pending = useStore(telemetryBus.pendingControls, count => count > 0);
  const blocked = useSessionStore(s => s.isFlashing || s.gdbServerStatus.clientConnected);
  const regions = useDebugStore(s => s.snapshot.memoryRegions);
  const hardwareMemorySlice = useDebugStore((s) => s.hardwareMemorySlice);
  const request = useDebugStore(s => s.memoryRequest);
  const memoryRevision = useDebugStore(s => s.memoryRevision);
  const memoryFocusAddr = useDebugStore((s) => s.memoryFocusAddr);

  const isCompact = density === 'compact';
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (isPopoutWindow() || telemetryBus.probexClient?.isConnected())
  );
  const isHalted = hardwareAttachedNow && !offlineCrashDump && status === 'halted';
  const popout = isPopoutWindow();
  const mainView = followGlobalFocus && !popout;
  const canRead = isHalted && !pending && !waitingForStep && !blocked && !probexSession?.streaming;
  const canEdit = canRead;

  const chip = useSessionStore(s => s.selectedChipId);
  const activeCoreIndex = useSessionStore(s => s.activeCoreIndex);
  const cycle = useDebugStore(s => s.snapshot.cycle);
  const pc = useDebugStore(s => s.snapshot.pc);
  const registers = useDebugStore(s => s.snapshot.registers);
  const xpiFlashOverrides = useSessionStore(s => s.xpiFlashOverrides);
  const range = isHalted ? flashAtStop({ selectedChipId: chip, activeCoreIndex, probexSession, xpiFlashOverrides },
    { cycle, pc, registers }) : undefined;
  const flashStart = range?.start, flashEnd = range?.end;
  // BroadcastChannel clones each snapshot. Keep an unchanged mapping stable.
  const flash = useMemo(() => flashStart === undefined || flashEnd === undefined
    ? undefined : { start: flashStart, end: flashEnd }, [flashStart, flashEnd]);
  const mainRequest = mainView ? request : null;

  const defaultBase = useMemo(() =>
    initialBaseAddr ??
    (offlineCrashDump?.memoryRegions ?? regions).find(r => r.name === 'SRAM')?.baseAddr ??
    defaultRamAddress(chip, activeCoreIndex) ??
    defaultArchBase(elf.header.architecture),
  [initialBaseAddr, offlineCrashDump, regions, chip, activeCoreIndex, elf.header.architecture]);

  const [baseAddr, setBaseAddr] = useState<number>((defaultBase & ~0xf) >>> 0);
  const [focus, setFocus] = useState<number>((initialBaseAddr ?? defaultBase) >>> 0);
  const [{ key: locationKey, revision: locatedRevision }, setLocation] = useState({ key: 0, revision: -1 });
  const [addrInput, setAddrInput] = useState<string>(() => formatHexAddr(initialBaseAddr ?? defaultBase));
  const [addrError, setAddrError] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [format, setFormat] = useState<MemoryWordFormat>('u8');
  const [littleEndian, setLittleEndian] = useState(true);
  const [editingByteAddr, setEditingByteAddr] = useTargetEdit<number | null>(null);
  const [byteDraft, setByteDraft] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [searchHits, setSearchHits] = useState<Set<number>>(new Set());
  const [searchMsg, setSearchMsg] = useState<string | null>(null);
  const [diffBaseline, setDiffBaseline] = useState<Map<number, number> | null>(null);

  const [windowRows, setWindowRows] = useState(INITIAL_VIRTUAL_ROWS);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(420);
  const listWrapRef = useRef<HTMLDivElement | null>(null);

  // Bounded 256-byte page cache populated automatically on jump and scroll.
  const pageCacheRef = useRef<PageCache>(new Map());
  // Resizing the viewport (including removal of an error row) may restart
  // prefetch while the same page is still on the wire.
  const pendingPage = useRef<{ page: number; bytes: Promise<Uint8Array | undefined> } | null>(null);
  const prevTarget = useRef({ elf: elf.id, chip, activeCoreIndex });
  const [cacheVersion, bumpCache] = React.useReducer(n => n + 1, 0);
  const [refresh, reread] = React.useReducer(n => n + 1, 0);

  const rowH = isCompact ? 20 : 24;

  useEffect(() => {
    const el = listWrapRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportH(el.clientHeight);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const locate = useCallback((address: number, revision = -1) => {
    const clean = address >>> 0;
    setBaseAddr((clean & ~0xf) >>> 0);
    setEditingByteAddr(null);
    setFocus(clean);
    setAddrInput(formatHexAddr(clean));
    setAddrError(false);
    setReadError(null);
    setScrollTop(0);
    setWindowRows(INITIAL_VIRTUAL_ROWS);
    setLocation(prev => ({ key: prev.key + 1, revision }));
  }, []);

  useEffect(() => {
    if (followGlobalFocus && memoryFocusAddr !== null) locate(memoryFocusAddr, memoryRevision);
  }, [followGlobalFocus, memoryFocusAddr, memoryRevision, locate]);

  useEffect(() => {
    const prev = prevTarget.current;
    if (prev.elf === elf.id && prev.chip === chip && prev.activeCoreIndex === activeCoreIndex) return;
    prevTarget.current = { elf: elf.id, chip, activeCoreIndex };
    if (initialBaseAddr === undefined && (!followGlobalFocus || memoryFocusAddr === null)) locate(defaultBase);
  }, [elf.id, chip, activeCoreIndex, initialBaseAddr, followGlobalFocus, memoryFocusAddr, locate, defaultBase]);

  useEffect(() => {
    if (!canEdit) setEditingByteAddr(null);
  }, [canEdit]);

  // A location change must also discard partial first pages from the previous view.
  useEffect(() => {
    pageCacheRef.current.clear();
    pendingPage.current = null;
    setReadError(null);
    bumpCache();
  }, [isHalted, chip, activeCoreIndex, cycle, flash, elf.id, offlineCrashDump, refresh, locationKey]);

  useEffect(() => {
    if (!canRead) pendingPage.current = null;
  }, [canRead]);

  // A manual read outside these banks never authorizes adjacent pages.
  const revision = followGlobalFocus ? memoryRevision : null;
  useEffect(() => {
    if (!canRead || mainRequest || readError) return;
    // A retry at the same address must wait for locate() to reset the old viewport.
    if (mainView && memoryFocusAddr !== null && locatedRevision !== revision) return;
    const pages = computeVisibleMemoryPages(baseAddr, scrollTop, viewportH, rowH);
    let cancelled = false;
    const current = () => !cancelled && (revision === null || useDebugStore.getState().memoryRevision === revision);
    const load = async () => {
      const read = popout ? readPopoutMemory : readMemoryWindow;
      for (const page of pages) {
        if (!current()) return;
        const cached = pageCacheRef.current.get(page);
        if (cached === null) return;
        if (cached) continue;
        const plan = memoryPageRead(chip, activeCoreIndex, baseAddr, page, flash);
        if (!plan) break;
        const { address, length, writable } = plan;
        const previous = mainView ? useDebugStore.getState().hardwareMemorySlice : null;
        if (previous && address >= previous.baseAddr &&
            address + length <= previous.baseAddr + previous.data.length) continue;
        const focused = address <= focus && focus < address + length;
        const pending = pendingPage.current?.page === page ? pendingPage.current : { page, bytes: read(address, length) };
        pendingPage.current = pending;
        try {
          const data = await pending.bytes;
          if (!current()) return;
          if (!data) {
            putCachedPage(pageCacheRef.current, page, null);
            setReadError(readFailure(tr('读取失败'), address, tr('目标状态已改变或当前不可读')));
            return;
          }
          const slice = { baseAddr: address, name: writable ? 'HW_SRAM' : 'HW_FLASH', data, writable };
          putCachedPage(pageCacheRef.current, page, slice);
          if (focused) {
            setReadError(null);
            const debug = useDebugStore.getState();
            if (mainView && debug.hardwareMemorySlice === previous) debug.setHardwareMemorySlice(slice);
          }
          bumpCache();
        } catch (error) {
          if (!current()) return;
          // A bus error must not be retried just because the error row resized the view.
          putCachedPage(pageCacheRef.current, page, null);
          setReadError(readFailure(tr('读取失败'), address, String(error)));
          return;
        } finally {
          // A resize can land between completion and the replacement effect.
          // Keep the result until that effect consumes it or changes pages.
          if (!cancelled && pendingPage.current === pending) pendingPage.current = null;
        }
      }
    };
    const timer = window.setTimeout(() => void load(), scrollTop === 0 ? 0 : 40);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [canRead, baseAddr, focus, memoryFocusAddr, locationKey, locatedRevision, revision, mainView, popout, scrollTop, viewportH, rowH,
    chip, activeCoreIndex, cycle, flash, mainRequest, readError, elf.id, refresh, tr]);

  const go = (address: number) => {
    if (mainView) {
      useDebugStore.getState().setMemoryFocusAddr(address);
    } else {
      locate(address);
      if (!followGlobalFocus) onAddressChange?.(address);
    }
  };
  const mark = (addr: number, size: number) => addr <= focus && focus < addr + size
    ? 'ring-1 ring-inset ring-oz-accent bg-oz-accent-soft' : '';

  const primary = mainView && !offlineCrashDump && (hardwareMemorySlice?.name !== 'HW_FLASH' ||
    (flash && hardwareMemorySlice.baseAddr >= flash.start && hardwareMemorySlice.baseAddr + hardwareMemorySlice.data.length <= flash.end))
    ? hardwareMemorySlice : null;
  const fallbackRegions = offlineCrashDump?.memoryRegions ?? (isHalted ? NO_REGIONS : regions);
  const memoryRegions = useMemo(() => {
    void cacheVersion;
    if (offlineCrashDump) return offlineCrashDump.memoryRegions;
    const cached = Array.from(pageCacheRef.current.values()).filter(slice => slice !== null);
    return primary ? [primary, ...cached, ...fallbackRegions] : [...cached, ...fallbackRegions];
  }, [offlineCrashDump, primary, fallbackRegions, cacheVersion]);

  const readByteAt = useCallback((address: number) => {
    void cacheVersion;
    return readMemoryByte(address, pageCacheRef.current, primary, fallbackRegions);
  }, [cacheVersion, primary, fallbackRegions]);

  const maxRows = Math.floor((0x100000000 - baseAddr) / 16);
  const effectiveRowCount = Math.min(windowRows, maxRows);
  const rowIndices = useMemo(
    () => Array.from({ length: effectiveRowCount }, (_, i) => i),
    [effectiveRowCount]
  );

  const handleViewportScroll = useCallback((top: number) => {
    setScrollTop(top);
    const firstRow = Math.floor(Math.max(0, top) / rowH);
    const visibleRows = Math.ceil(viewportH / rowH);
    if (firstRow + visibleRows >= effectiveRowCount - 64 && effectiveRowCount < maxRows) {
      setWindowRows((prev) => Math.min(maxRows, prev + ROW_GROW_CHUNK));
    }
  }, [rowH, viewportH, effectiveRowCount, maxRows]);

  const handleJump = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseMemoryAddressInput(addrInput, elf.symbols);
    if (parsed !== null) {
      setAddrError(false);
      go(parsed);
    } else {
      setAddrError(true);
    }
  };

  const handleReadClick = () => {
    const address = addrInput.trim() ? parseMemoryAddressInput(addrInput, elf.symbols) : focus;
    if (address === null) {
      setAddrError(true);
      return;
    }
    setAddrError(false);
    const aligned = (address & ~0xf) >>> 0;
    if (!memoryPageRead(chip, activeCoreIndex, aligned, (aligned & ~255) >>> 0, flash)) {
      if (!mainView) {
        setReadError(readFailure(tr('读取失败'), aligned, tr('超出可自动读取的 RAM 或 Flash 范围')));
        return;
      }
      // This permission is never retained for a later halt, jump, or scroll.
      requestHardwareMemoryPage(address, true);
      return;
    }
    if (mainView) {
      // A second read of the same address also supersedes any in-flight jump.
      useDebugStore.getState().setHardwareMemorySlice(null);
      go(address);
    } else if (address !== focus) {
      go(address);
    } else {
      reread();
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
          const byte = primary ? readByteAt(reg.baseAddr + i + j).val : data[i + j];
          if (byte !== needle[j]) {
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
      go(firstHitAddr);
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

  // XIP images can have boot metadata and vectors before the code.
  const shortcuts = elf.sections
    .filter(s => s.region !== 'META' && s.size > 0)
    .filter((s, index) => index < 4 || s.name === '.text');

  return (
    <div className="@container/memory h-full w-full flex flex-col min-h-0 overflow-auto bg-oz-canvas font-mono">
      {/* Toolbar */}
      <div className="px-2.5 py-1.5 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0 py-0.5 whitespace-nowrap [&>*]:shrink-0">
          <form onSubmit={handleJump} className="flex items-center gap-1">
            <Input
              size="xs"
              value={addrInput}
              onChange={(e) => {
                setAddrInput(e.target.value);
                if (addrError) setAddrError(false);
              }}
              placeholder={formatHexAddr(focus)}
              title={tr('检索符号名或十六进制地址...')}
              aria-invalid={addrError || undefined}
              className={`w-32 ${addrError ? 'border-oz-danger focus:border-oz-danger' : ''}`}
            />
            <Button type="submit" size="xs" variant="secondary" title={tr('跳转')}>
              <ArrowRight className="w-3 h-3" />
            </Button>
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
          {/* Keep the overlay scrollbar away from the two input fields. */}
          {shortcuts.length > 0 && (
            <Select size="xs" aria-label={tr('ELF 节区')} className="w-30 @min-[800px]/memory:hidden"
              value="" onChange={e => {
                const section = shortcuts[e.currentTarget.selectedIndex - 1];
                if (section) go(section.addr);
              }}>
              <option value="" disabled>{tr('ELF 节区')}</option>
              {shortcuts.map(sec => <option key={sec.name} value={sec.name}>{sec.name}</option>)}
            </Select>
          )}
          {shortcuts.map(sec => (
            <Button key={sec.name} size="xs" variant="secondary" mono
              className="@max-[800px]/memory:hidden" onClick={() => go(sec.addr)}>
              {sec.name}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 min-w-0 py-0.5 whitespace-nowrap [&>*]:shrink-0">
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
          <Button
            size="xs"
            variant="secondary"
            mono
            disabled={format === 'u8'}
            onClick={() => setLittleEndian((v) => !v)}
            title={tr('切换字节序 (Little-Endian / Big-Endian)')}
          >
            {littleEndian ? 'LE' : 'BE'}
          </Button>
          {hardwareAttachedNow && (
            <Button
              size="xs"
              variant="accent"
              disabled={!canRead}
              onClick={handleReadClick}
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
            <StableLabel labels={['Diff', tr('清基准')]} index={diffBaseline ? 1 : 0} />
          </Button>
          <Button size="xs" variant="secondary" onClick={exportBin} disabled={!page.length} title={`${tr('导出')} ${page.length} B ${tr('二进制镜像 (.bin)')}`}>
            <Download className="w-3 h-3" />
          </Button>
        </div>
      </div>

      {(mainRequest?.error || readError) && (
        <div role="alert" className="px-3 py-1 text-xs text-oz-danger-text">
          {mainRequest?.error ? readFailure(tr('读取失败'), mainRequest.address, mainRequest.error) : readError}
        </div>
      )}
      {/* Keep header and rows on the same horizontal scroll axis. */}
      <div className="flex-1 min-h-24 overflow-x-auto">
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
            <span className="pl-3 flex items-center gap-1.5">
              ASCII
              <span role="status" className="text-oz-accent-text truncate" title={searchMsg ?? undefined}>{searchMsg}</span>
            </span>
          </div>

          {/* Continuous Virtualized Memory Viewport with on-scroll page loading */}
          <div ref={listWrapRef} className="flex-1 min-h-0 flex flex-col">
          <VirtualList
            key={locationKey}
            items={rowIndices}
            rowHeight={rowH}
            onViewportScroll={handleViewportScroll}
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
    </div>
  );
};
