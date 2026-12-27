// SPDX-License-Identifier: BSD-3-Clause
import { observeDisplaySize } from '../ui/observeDisplaySize';
import { contextMenuPosition } from '../ui/contextMenuPosition';
import { asyncCallback } from '../engine/asyncCallback';
import { useDwarfSource } from '../controllers/useDwarfSource';
import { useDebugStore } from '../stores/useDebugStore';
import { Activity, AlertTriangle, ArrowLeft, ArrowRight, CornerRightDown, Crosshair, History, Play, RotateCcw, SplitSquareHorizontal, X } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { windowTop } from '../engine/codeNavigation';
import { demangleCppSymbol } from '../engine/demangler';
import { isInstructionAllowedBySubset } from '../engine/disassembler';
import { memberPath, type HoverValue } from '../engine/sourceInspection';
import { breakpointLine, sourceRow } from '../engine/sourceLineIndex';
import { committedStep } from '../engine/stepTiming';
import { useWorkspaceText } from '../i18n';
import {
    Breakpoint,
    CodeViewMode,
    DisasmInstruction,
    InstructionTraceEntry,
    ParsedElfImage,
    RiscvIsaExtensions,
    SourceFile, StackFrame,
    UiDensity,
    WatchValueType,
} from '../types/debugger';
import { FileInput, Input, StableLabel, TextButton, VirtualList } from '../ui';

interface CodeDisasmViewProps {
  elf: ParsedElfImage;
  sourceFiles: SourceFile[];
  viewMode: CodeViewMode;
  autoSplitSource?: boolean;
  onChooseSourceLayout?: (split: boolean) => void;
  selectedSourcePath: string | null;
  openSourcePaths: string[];
  pc: number;
  cycle: number;
  followPc: boolean;
  onFollowPc: (follow: boolean) => void;
  frame: StackFrame | null;
  breakpoints: Breakpoint[];
  focusAddress: number | null;
  riscvSubset: RiscvIsaExtensions;
  density: UiDensity;
  onChangeViewMode: (mode: CodeViewMode) => void;
  onSelectSourceFile: (path: string, mode?: CodeViewMode) => void;
  onPickSources: (input: HTMLInputElement | null, mode: CodeViewMode) => void;
  onOpenSources: (files: FileList, mode: CodeViewMode) => void;
  onCloseSourceTab: (path: string) => void;
  onToggleBreakpoint: (address: number, symbolName?: string, sourceLocation?: string, sourceFile?: SourceFile) => void;
  onJumpToAddress: (address: number) => void;
  onEvaluateHoverToken?: (token: string) => Promise<HoverValue | null>;
  onAddEvaluatedWatch?: (name: string, addr: number, type: WatchValueType) => void;
  onRunToAddress?: (addr: number) => void;
  onSetPcHere?: (addr: number) => void;
  onJumpToMemory?: (addr: number) => void;
  coverageMap?: Map<number, number>;
  coverageVersion?: number;
  traceHistory?: InstructionTraceEntry[];
  onClearCoverage?: () => void;
}

type FlatCodeRow =
  | { kind: 'symbol'; key: string; label: string; address: number }
  | { kind: 'source-banner'; key: string; file: string; address: number; line: number }
  | { kind: 'inst'; key: string; inst: DisasmInstruction };

const OVERSCAN_ROWS = 2;

// The virtual canvas has the same total height on a PC jump. Scroll while
// WebKit still has the previous clean layout, before React patches all the
// instruction text. A post-mutation scroll would force synchronous layout.
type SpacerProps = {
  origin: number;
  height: number;
  extent: number;
  viewport: React.RefObject<HTMLDivElement | null>;
  lastTop: React.MutableRefObject<number>;
};
class CodeSpacer extends React.PureComponent<SpacerProps> {
  getSnapshotBeforeUpdate(prev: SpacerProps) {
    const { origin, extent, viewport, lastTop } = this.props;
    if (viewport.current && origin !== prev.origin && extent === prev.extent && lastTop.current !== origin) {
      viewport.current.scrollTo({ top: origin, behavior: 'instant' });
      return origin;
    }
    return null;
  }

  componentDidUpdate(_: SpacerProps, _state: unknown, applied: number | null) {
    if (applied !== null) this.props.lastTop.current = applied;
  }

  render() {
    return <div key={this.props.origin} aria-hidden style={{ height: this.props.height }} />;
  }
}

const C_KEYWORDS = new Set([
  'void', 'int', 'uint8_t', 'uint16_t', 'uint32_t', 'int32_t', 'float', 'double',
  'volatile', 'extern', 'static', 'const', 'typedef', 'struct', 'return', 'while',
  'for', 'if', 'else', 'switch', 'case', 'break', 'continue', 'sizeof', 'unsigned',
  'signed', 'char', 'short', 'long', 'bool', 'inline',
]);

function renderHighlightedLine(text: string, lang: SourceFile['language']): React.ReactNode {
  if (!text) return '\u00A0';
  const trimmed = text.trimStart();

  if ((lang === 'c' || lang === 'h') && trimmed.startsWith('#')) {
    return <span className="text-oz-code-branch">{text}</span>;
  }

  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    (lang === 'asm' && trimmed.startsWith('#'))
  ) {
    return <span className="text-oz-code-cmt italic">{text}</span>;
  }

  let codePart = text;
  let commentPart = '';
  const slashIdx = text.indexOf('//');
  const blockIdx = text.indexOf('/*');
  const hashIdx = lang === 'asm' ? text.indexOf('#') : -1;
  const candidates = [slashIdx, blockIdx, hashIdx].filter((i) => i >= 0);
  if (candidates.length > 0) {
    const cut = Math.min(...candidates);
    codePart = text.slice(0, cut);
    commentPart = text.slice(cut);
  }

  if (lang === 'asm' || lang === 'ld') {
    const labelMatch = codePart.match(/^(\s*)([A-Za-z0-9_.$]+:)([\s\S]*)$/);
    if (labelMatch) {
      return (
        <>
          <span>{labelMatch[1]}</span>
          <span className="text-oz-accent-text font-semibold">{labelMatch[2]}</span>
          <span className="text-oz-text">{labelMatch[3]}</span>
          {commentPart && <span className="text-oz-faint italic">{commentPart}</span>}
        </>
      );
    }
    const dirMatch = codePart.match(/^(\s*)(\.[A-Za-z0-9_]+|MEMORY|SECTIONS|ENTRY|PROVIDE)([\s\S]*)$/);
    if (dirMatch) {
      return (
        <>
          <span>{dirMatch[1]}</span>
          <span className="text-oz-code-branch font-medium">{dirMatch[2]}</span>
          <span className="text-oz-text">{dirMatch[3]}</span>
          {commentPart && <span className="text-oz-faint italic">{commentPart}</span>}
        </>
      );
    }
  }

  // Keep punctuation grouped. Identifier boundaries are interaction targets.
  const parts: React.ReactNode[] = [];
  let from = 0;
  let path: string | undefined;
  for (const match of codePart.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b|0x[0-9A-Fa-f]+[UuLl]*|\b\d+(?:\.\d+)?[fFuUlL]*\b|"[^"]*"/g)) {
    const token = match[0];
    const style = token.startsWith('"') ? 'text-oz-code-src'
      : /^\d/.test(token) ? 'text-oz-code-num'
      : C_KEYWORDS.has(token) ? 'text-oz-code-kw font-medium' : null;

    const gap = codePart.slice(from, match.index);
    const index = path && gap.trim() === '[' && /^\d+$/.test(token) && /^\s*\]/.test(codePart.slice(match.index + token.length))
      ? path + '[' + token + ']' : undefined;
    path = style ? undefined : memberPath(path, gap, token);
    if (gap) parts.push(gap);
    parts.push(style ? <span key={match.index} data-identifier={index} className={index ? style + " hover:underline cursor-pointer" : style}>{token}</span>
      : <span key={match.index} data-identifier={path} className={path ? "hover:underline cursor-pointer" : undefined}>{token}</span>);
    from = match.index + token.length;
  }
  if (from < codePart.length) parts.push(codePart.slice(from));
  return <span className="text-oz-text">{parts}
    {commentPart && <span className="text-oz-faint italic">{commentPart}</span>}
  </span>;
}

const HighlightedLine = React.memo(function HighlightedLine({ text, lang }: {
  text: string; lang: SourceFile['language'];
}) {
  return renderHighlightedLine(text, lang);
});

export const CodeDisasmView: React.FC<CodeDisasmViewProps> = ({
  elf,
  sourceFiles,
  viewMode: requestedMode,
  autoSplitSource = false,
  onChooseSourceLayout,
  selectedSourcePath,
  openSourcePaths,
  pc, cycle, followPc, onFollowPc, frame,
  breakpoints,
  focusAddress,
  riscvSubset,
  density,
  onChangeViewMode,
  onSelectSourceFile,
  onPickSources, onOpenSources,
  onCloseSourceTab,
  onToggleBreakpoint,
  onJumpToAddress: setAddress,
  onEvaluateHoverToken,
  onAddEvaluatedWatch,
  onRunToAddress,
  onSetPcHere,
  onJumpToMemory,
  coverageMap,
  coverageVersion,
  traceHistory,
  onClearCoverage,
}) => {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const rowHeight = isCompact ? 20 : 24;
  const hasSource = sourceFiles.length > 0;
  const picker = useRef<HTMLInputElement>(null);
  const pendingMode = useRef<CodeViewMode>('source');
  const pick = (mode: CodeViewMode) => {
    pendingMode.current = mode;
    onPickSources(picker.current, mode);
  };
  const [jumpInput, setJumpInput] = useState('');
  const [showCoverage, setShowCoverage] = useState(true);
  const [showTraceDrawer, setShowTraceDrawer] = useState(false);


  const coveragePercent = useMemo(() => {
    void coverageVersion;
    if (!coverageMap || elf.instructions.length === 0) return 0;
    return (coverageMap.size / elf.instructions.length) * 100;
  }, [coverageMap, coverageVersion, elf.instructions]);

  // Right-click context menu for Run to Cursor / Set Next Statement (Set PC Here)
  const [ctxMenu, setCtxMenu] = useState<InstructionMenu | null>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  // Code Hover Inspect Popover state
  const [hoverCard, setHoverCard] = useState<{
    token: string;
    result: HoverValue;
    x: number;
    y: number;
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const evaluateToken = useCallback((name: string) =>
    onEvaluateHoverToken?.(name) ?? null, [onEvaluateHoverToken, frame]);
  const inspectTokenAtEvent = useCallback(
    (token: string, e: React.MouseEvent) => {
      if (!onEvaluateHoverToken) return;
      const clean = token.trim();
      if (!clean || C_KEYWORDS.has(clean)) return;
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
      const clientX = e.clientX;
      const clientY = e.clientY;
      const ticket = hoverTimerRef.current = window.setTimeout(asyncCallback(async () => {
        const res = await evaluateToken(clean);
        if (hoverTimerRef.current !== ticket) return;
        setHoverCard((res?.ok || res?.unavailable) && res.typeName !== 'code'
          ? { token: clean, result: res, x: clientX, y: clientY } : null);
      }), 160);
    },
    [onEvaluateHoverToken, frame, evaluateToken]
  );

  const cancelHoverInspect = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const leaveToken = useCallback(() => {
    cancelHoverInspect();
    hoverTimerRef.current = window.setTimeout(() => setHoverCard(null), 200);
  }, [cancelHoverInspect]);
  const sourceByAddress = useMemo(() => {
    const index = new Map<number, { path: string; line: number; text: string }>();
    for (const file of sourceFiles) {
      for (const line of file.lines) {
        if (!line.addresses.length) continue;
        const location = { path: file.path || file.name, line: line.line, text: line.text };
        for (const address of line.addresses) index.set(address >>> 0, location);
      }
    }
    return index;
  }, [sourceFiles]);

  const addr = (focusAddress ?? pc) >>> 0;
  const mappedHere = sourceByAddress.get(addr);
  // Only adapt an opened, mapped source. Keep the requested mode for DWARF
  // loading and navigation so a resize never changes stepping or saved state.
  const panel = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const responsiveSource = autoSplitSource && requestedMode === 'source' && elf.instructions.length > 0;
  React.useLayoutEffect(() => {
    const host = panel.current;
    if (!host || !responsiveSource) return;
    const measure = () => setWide(host.clientWidth >= 1400);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [responsiveSource]);
  const viewMode = responsiveSource && wide && mappedHere ? 'split' : requestedMode;

  const inspectionEpoch = useRef(0);
  React.useLayoutEffect(() => {
    if (hoverCard) setHoverCard(null);
    if (ctxMenu) setCtxMenu(null);
    return () => { inspectionEpoch.current++; cancelHoverInspect(); };
  }, [elf, pc, cycle, viewMode, selectedSourcePath, evaluateToken, cancelHoverInspect]);

  // Virtual viewport tracking
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const lastScrollTop = useRef(0);
  const [viewportH, setViewportH] = useState(520);
  const scrollRafRef = useRef<number | null>(null);

  React.useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const updateHeight = () => {
      const h = el.clientHeight;
      if (!h) return;
      // When Dockview reparents the editor, WebKit can drop the native scroll
      // offset without a scroll event. The virtual rows still start at the
      // committed offset. Don't interrupt a user scroll waiting for its frame.
      if (scrollRafRef.current === null && lastScrollTop.current && el.scrollTop === 0) {
        el.scrollTo({ top: lastScrollTop.current, behavior: 'instant' });
      }
      setViewportH(h);
    };
    el.style.setProperty('overflow-anchor', 'none');
    el.style.contain = 'layout paint';
    lastScrollTop.current = el.scrollTop;
    const stopObserving = observeDisplaySize(el, updateHeight);
    return () => {
      stopObserving();
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, [viewMode]);

  const fileByPath = useMemo(() => {
    const map = new Map<string, SourceFile>();
    for (const sf of sourceFiles) {
      map.set(sf.path || sf.name, sf);
    }
    return map;
  }, [sourceFiles]);

  const remotePoints = useDebugStore(s => s.gdbPoints);
  const bpMap = useMemo(() => {
    const m = new Map<number, Breakpoint>();
    for (const bp of breakpoints) {
      if (bp.unresolved) continue;
      m.set(bp.address >>> 0, bp);
      for (const pc of bp.extraAddresses ?? []) m.set(pc, bp);
    }
    for (const [kind, address] of remotePoints) {
      if (kind < 2) m.set(address, { id: 'gdb-' + address, address, enabled: true, type: 'HW', hitCount: 0 });
    }
    return m;
  }, [breakpoints, remotePoints]);

  const selectedFile = selectedSourcePath ? fileByPath.get(selectedSourcePath) : undefined;
  const activeSourceFile = mappedHere ? fileByPath.get(mappedHere.path)
    : selectedFile && !selectedFile.fromDwarf && !elf.dwarfAddressLines?.length ? selectedFile : undefined;

  type Destination = { address: number; mode: CodeViewMode; path?: string | null };
  const [trail, setTrail] = useState<{ back: Destination[]; forward: Destination[] }>({ back: [], forward: [] });
  const here = (): Destination => ({ address: focusAddress ?? pc, mode: requestedMode, path: selectedSourcePath });
  function visit(dest: Destination) {
    const file = dest.path ?? sourceByAddress.get(dest.address)?.path;
    setAddress(dest.address);
    if (dest.mode === 'source' || dest.mode === 'split') {
      if (file && fileByPath.has(file)) onSelectSourceFile(file, dest.mode);
      else onChangeViewMode(dest.mode);
    } else onChangeViewMode(dest.mode);
    requestRecenter();
  }
  function navigate(dest: Destination) {
    setTrail({ back: [...trail.back.slice(-63), here()], forward: [] });
    visit(dest);
  }
  function traverse(direction: 'back' | 'forward') {
    const next = trail[direction].at(-1);
    if (!next) return;
    const other = direction === 'back' ? 'forward' : 'back';
    setTrail({ ...trail, [direction]: trail[direction].slice(0, -1), [other]: [...trail[other], here()] });
    visit(next);
  }
  // Keep instruction row callbacks stable across stop snapshots.
  const location = useRef(here());
  React.useLayoutEffect(() => { location.current = here(); });
  const onJumpToAddress = useCallback((address: number) => {
    const from = location.current;
    setAddress(address);
    setTrail(old => ({ back: [...old.back.slice(-63), from], forward: [] }));
  }, [setAddress]);
  const sourceActions = {
    onMouseOver: (e: React.MouseEvent) => {
      const name = (e.target as HTMLElement).dataset.identifier;
      if (name) inspectTokenAtEvent(name, e);
    },
    onMouseOut: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).dataset.identifier) leaveToken();
    },
    onMouseDown: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).dataset.identifier && e.detail > 1) e.preventDefault();
    },
    onClick: (e: React.MouseEvent) => {
      const name = (e.target as HTMLElement).dataset.identifier;
      if (!name) return;
      e.stopPropagation();
      const functions = elf.symbols.filter(s => s.type === 'FUNC' && s.name === name && s.sectionIndex);
      if (functions.length === 1) navigate({ address: (functions[0]!.value & ~1) >>> 0, mode: requestedMode });
    },
    onDoubleClick: async (e: React.MouseEvent) => {
      const name = (e.target as HTMLElement).dataset.identifier;
      if (!name || !onAddEvaluatedWatch || elf.symbols.some(s => s.type === 'FUNC' && s.name === name)) return;
      e.stopPropagation();
      cancelHoverInspect();
      const epoch = inspectionEpoch.current;
      const result = await evaluateToken(name);
      if (epoch === inspectionEpoch.current && result?.pin) {
        onAddEvaluatedWatch(result.pin.name, result.pin.address, result.pin.type);
        setHoverCard(null);
      }
    },
  };
  function changeMode(mode: CodeViewMode) {
    if (mode === 'source' || mode === 'split') onChooseSourceLayout?.(mode === 'split');
    const address = (focusAddress ?? pc) >>> 0;
    const location = sourceByAddress.get(address);
    if ((mode === 'source' || mode === 'split') && location) {
      if (openSourcePaths.includes(location.path)) onSelectSourceFile(location.path, mode);
      else onChangeViewMode(mode);
    } else onChangeViewMode(mode);
  }

  // Flatten Mixed / Disassembly rows into an indexed array for O(1) virtual scrolling
  const { flatDisasmRows, addrToRowIdx } = useMemo(() => {
    const rows: FlatCodeRow[] = [];
    const idxMap = new Map<number, number>();
    const insts = elf.instructions;
    for (let i = 0; i < insts.length; i++) {
      const inst = insts[i]!;
      const prev = i > 0 ? insts[i - 1] : undefined;
      if (inst.symbolLabel) {
        rows.push({
          kind: 'symbol',
          key: `sym-${inst.address}-${i}`,
          label: inst.symbolLabel,
          address: inst.address,
        });
      }
      if (viewMode === 'mixed') {
        const line = inst.sourceLine;
        const file = inst.sourceFile;
        if (file && line && (file !== prev?.sourceFile || line !== prev?.sourceLine || inst.symbolLabel)) {
          rows.push({
            kind: 'source-banner',
            key: `src-${i}`,
            file: file.split('/').pop() || file,
            address: inst.address,
            line,
          });
        }
      }
      idxMap.set(inst.address >>> 0, rows.length);
      rows.push({
        kind: 'inst',
        key: `ins-${inst.address}-${i}`,
        inst,
      });
    }
    return { flatDisasmRows: rows, addrToRowIdx: idxMap };
  }, [elf.instructions, viewMode]);

  const totalCount = viewMode === 'source' && activeSourceFile
    ? activeSourceFile.lines.length
    : flatDisasmRows.length;
  const offsets = useMemo(() => new WeakMap<SourceFile, number>(), [elf]);
  const source = viewMode === 'source' ? activeSourceFile : null;
  const splitRow = viewMode === 'split' && activeSourceFile ? sourceRow(activeSourceFile, addr) : -1;
  const linked = addr !== pc ? activeSourceFile?.lines[splitRow]?.addresses : undefined;
  const targetRow = viewMode === 'source' && activeSourceFile
    ? sourceRow(activeSourceFile, addr)
    : addrToRowIdx.get(addr) ?? -1;

  // Compute the destination before rendering the virtual rows. Only changing
  // focus should recenter the view. A manual scroll keeps its own position.
  const [recenter, requestRecenter] = React.useReducer(n => n + 1, 0);
  const anchor = useMemo(() => ({ viewMode, targetRow, viewportH, rowHeight, totalCount, source }),
    [viewMode, targetRow, viewportH, rowHeight, totalCount, focusAddress, source, elf, recenter]);
  const [position, setPosition] = useState<{
    anchor: typeof anchor | null; top: number; origin: number;
  }>({ anchor: null, top: 0, origin: 0 });
  let scrollTop = position.top;
  if (position.anchor !== anchor) {
    const current = position.anchor?.viewMode === viewMode && position.anchor.source === source
      ? position.top : source ? offsets.get(source) ?? 0 : 0;
    scrollTop = windowTop(current, targetRow, rowHeight, viewportH, totalCount);
    // Adjust our own state before React reconciles the children. Scheduling
    // this from a layout effect would commit the whole window twice.
    if (position.top !== scrollTop || position.anchor?.viewMode !== viewMode || position.anchor.source !== source) {
      setPosition({ anchor, top: scrollTop, origin: scrollTop });
    }
  }

  // Handle initial mount, view switches and resized canvases after layout.
  React.useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    if (lastScrollTop.current !== scrollTop) {
      lastScrollTop.current = scrollTop;
      container.scrollTo({ top: scrollTop, behavior: 'instant' });
    }
  }, [anchor]);

  React.useLayoutEffect(() => { committedStep(pc); });

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    cancelHoverInspect();
    setHoverCard(null);
    const scroller = e.currentTarget;
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = null;
    // WebKit also emits scroll for our own jumps. Never enqueue that event
    // as a manual scroll, or commit an offset measured for an older window.
    if (scroller.scrollTop === position.top) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (scroller !== scrollContainerRef.current) return;
      const top = scroller.scrollTop;
      lastScrollTop.current = top;
      if (source) offsets.set(source, top);
      setPosition(prev => prev === position && top !== prev.top
        ? { anchor, top, origin: prev.origin } : prev);
    });
  }, [anchor, position, source, offsets, cancelHoverInspect]);

  const isRiscv = elf.header.architecture === 'RISCV_RV32';

  const subsetViolations = useMemo(() => isRiscv
    ? elf.instructions.filter(inst => !isInstructionAllowedBySubset(inst.isaExt, riscvSubset))
    : [], [elf.instructions, isRiscv, riscvSubset]);
  const firstViolation = subsetViolations[0];

  function returnToPc() {
    onFollowPc(true);
    visit({ address: pc, mode: requestedMode });
  }
  const handleJumpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = jumpInput.trim().replace(/^0x/i, '');
    const parsed = parseInt(cleaned, 16);
    if (!Number.isNaN(parsed)) {
      navigate({ address: parsed >>> 0, mode: requestedMode });
      setJumpInput('');
    }
  };

  const openTabs = useMemo(() => {
    const resolved: SourceFile[] = [];
    for (const p of openSourcePaths) {
      const f = fileByPath.get(p);
      if (f) resolved.push(f);
    }
    if (activeSourceFile && !resolved.includes(activeSourceFile)) {
      resolved.push(activeSourceFile);
    }
    return resolved;
  }, [openSourcePaths, fileByPath, activeSourceFile]);

  const activeFileFirstMappedAddr = useMemo(() => {
    if (!activeSourceFile) return null;
    for (const ln of activeSourceFile.lines) {
      if (ln.addresses.length > 0) return ln.addresses[0]! >>> 0;
    }
    return null;
  }, [activeSourceFile]);

  const activeFileMappedCount = useMemo(() => {
    if (!activeSourceFile) return 0;
    let count = 0;
    for (const ln of activeSourceFile.lines) {
      if (ln.addresses.length > 0) count++;
    }
    return count;
  }, [activeSourceFile]);

  // Compute virtual window bounds
  const startIdx = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN_ROWS);
  const visibleCount = Math.ceil(viewportH / rowHeight) + OVERSCAN_ROWS * 2;
  const endIdx = Math.min(totalCount, startIdx + visibleCount);

  const { missing: missingSource, reason, original, retry, locate } = useDwarfSource(elf, requestedMode, addr, sourceFiles, sourceByAddress,
    flatDisasmRows, startIdx, endIdx);

  const spacer = <CodeSpacer origin={position.origin} height={startIdx * rowHeight}
    extent={totalCount * rowHeight} viewport={scrollContainerRef} lastTop={lastScrollTop} />;

  // Only the empty spacer remounts on a jump. Wheel scrolling
  // rotates only the rows leaving the window and preserves overlapping nodes.
  const originIdx = Math.max(0, Math.floor(position.origin / rowHeight) - OVERSCAN_ROWS);
  const firstSlot = ((startIdx - originIdx) % visibleCount + visibleCount) % visibleCount;
  const slotKey = (i: number) => (firstSlot + i) % visibleCount;

  // Drop keyboard focus if its old slot now represents another instruction.
  const focusedRow = useRef<{ node: HTMLElement; key: string } | null>(null);
  const trackFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    const key = e.target.closest<HTMLElement>('[data-virtual-row]')?.dataset.virtualRow;
    focusedRow.current = key ? { node: e.target, key } : null;
  };
  React.useLayoutEffect(() => {
    const focused = focusedRow.current;
    if (focused && focused.node.closest<HTMLElement>('[data-virtual-row]')?.dataset.virtualRow !== focused.key) {
      focused.node.blur();
      focusedRow.current = null;
    }
    cancelHoverInspect();
  }, [startIdx, viewMode, cancelHoverInspect]);

  return (
    <section ref={panel} className="@container/editor flex-1 flex flex-col min-w-0 min-h-0 bg-oz-canvas">
      {/* Code Pane Header Bar */}
      <div data-code-toolbar
        className={`${
          isCompact ? 'min-h-8 px-2.5' : 'min-h-9 px-3'
        } bg-oz-panel border-b border-oz-border flex items-center gap-3 overflow-x-auto whitespace-nowrap [&>*]:shrink-0 py-1 shrink-0 @max-[900px]/editor:flex-wrap @max-[900px]/editor:gap-y-1`}
      >
        <div className="flex items-center gap-2 [&>*]:shrink-0">
          <FileInput multiple hidden aria-label={tr("打开源码文件")} ref={picker}
            onChange={e => {
              const files = e.currentTarget.files;
              if (files?.length) onOpenSources(files, pendingMode.current);
              e.currentTarget.value = '';
            }}
          />
          {/* Mode Switch */}
          <div className="flex items-center gap-0.5 p-0.5 bg-oz-canvas rounded border border-oz-border shrink-0">
            {(
              [
                { id: 'mixed', label: 'Mixed' },
                { id: 'split', label: 'Split' },
                { id: 'source', label: 'Source' },
                { id: 'disassembly', label: 'Disassembly' },
              ] as Array<{ id: CodeViewMode; label: string }>
            ).map((m) => (
              <TextButton
                key={m.id}
                type="button"
                title={m.label}
                aria-pressed={viewMode === m.id}
                onClick={() => changeMode(m.id)}
                className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                  viewMode === m.id
                    ? 'bg-oz-elevated text-oz-accent-text'
                    : 'text-oz-muted hover:text-oz-text'
                }`}
              >
                {m.label}
              </TextButton>
            ))}
          </div>

          <TextButton type="button" className="shrink-0 text-xs text-oz-accent-text cursor-pointer"
            title={tr("选择一个或多个本地源码文件")} onClick={() => pick(requestedMode === 'disassembly' ? 'source' : requestedMode)}>
            {tr("+ 源码")}
          </TextButton>
        </div>
        {/* Let tabs and diagnostics scroll without moving the navigation controls. */}
        <div className={`flex flex-1 items-center gap-2 overflow-x-auto [&>*]:shrink-0 ${
          hasSource || elf.dwarfStats?.mappedAddresses || firstViolation ? 'basis-32 h-8' : ''
        }`}>
          {/* Open File Tabs for Source & Split modes */}
          {hasSource && (viewMode === 'source' || viewMode === 'split') && (
            <div className="flex items-center gap-1">
              {openTabs.map((sf) => {
                const key = sf.path || sf.name;
                const isActive = (activeSourceFile?.path || activeSourceFile?.name) === key;
                const preview = !openSourcePaths.includes(key);
                const hasPcInTab = sourceRow(sf, pc) !== -1;
                return (
                  <div
                    key={key}
                    data-source-preview={preview || undefined}
                    className={`group inline-flex items-center gap-1 px-2 py-0.5 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                      isActive
                        ? 'bg-oz-elevated text-oz-text'
                        : 'text-oz-muted hover:text-oz-text hover:bg-oz-surface'
                    }`}
                  >
                    <TextButton
                      type="button"
                      onClick={() => preview ? onSelectSourceFile(key, requestedMode) : navigate({ address: sourceRow(sf, pc) >= 0 ? pc :
                        sf.lines.find(l => l.addresses.length)?.addresses[0] ?? addr, path: key, mode: requestedMode })}
                      title={preview ? key + ' · ' + tr('点击固定预览') : key}
                      className="inline-flex items-center gap-1 cursor-pointer"
                    >
                      <span className={preview ? "italic" : undefined}>{sf.name}</span>
                      {hasPcInTab && (
                        <span className="text-[10px] text-oz-accent-text font-semibold">PC</span>
                      )}
                    </TextButton>
                    {!preview && openTabs.length > 1 && (
                      <TextButton
                        type="button"
                        aria-label={tr("关闭") + " " + sf.name}
                        onClick={() => onCloseSourceTab(key)}
                        className="text-oz-faint hover:text-oz-text opacity-60 group-hover:opacity-100 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </TextButton>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {viewMode !== 'source' && elf.dwarfStats && elf.dwarfStats.mappedAddresses > 0 && (
            <span className="text-[10px] font-mono text-oz-success-text whitespace-nowrap shrink-0 tabular-nums">
              DWARF · {elf.dwarfStats.mappedAddresses} {tr("条指令映射")}
            </span>
          )}

          {firstViolation && viewMode !== 'source' && (
            <TextButton
              type="button"
              className="inline-flex items-center gap-1 text-[11px] font-mono text-oz-warning-text whitespace-nowrap shrink-0 hover:underline"
              title={`${tr("跳到首条指令")} 0x${firstViolation.address.toString(16).padStart(8, '0')} · ${firstViolation.mnemonic} · ${tr("需要")} ${firstViolation.isaExt}`}
              onClick={() => onJumpToAddress(firstViolation.address)}
            >
              <AlertTriangle className="w-3 h-3" />
              {subsetViolations.length} {tr("条指令超出当前子集")}
            </TextButton>
          )}
        </div>

        {/* Jump to Address + Coverage / Trace Toggles */}
        <form onSubmit={handleJumpSubmit} className="flex items-center gap-1.5 shrink-0 @max-[900px]/editor:basis-full @max-[540px]/editor:gap-1">
          {(['back', 'forward'] as const).map(dir => (
            <TextButton type="button" key={dir} title={dir === 'back' ? tr("后退") : tr("前进")} disabled={!trail[dir].length}
              className="px-1 text-oz-secondary disabled:opacity-30" onClick={() => traverse(dir)}>
              {dir === 'back' ? <ArrowLeft className="size-3" /> : <ArrowRight className="size-3" />}
            </TextButton>
          ))}
          <TextButton type="button" title={tr("跟随 PC")} aria-pressed={followPc}
            className={`text-[11px] ${followPc ? 'text-oz-muted' : 'text-oz-warning-text'}`}
            onClick={() => followPc ? onFollowPc(false) : returnToPc()}>
            <StableLabel labels={[tr("跟随"), tr("已固定")]} index={followPc ? 0 : 1} />
          </TextButton>
          <TextButton
            type="button"
            onClick={() => setShowCoverage((v) => !v)}
            title={tr("停点 PC 覆盖率与命中计数，仅包括暂停和单步观测到的指令")}
            className={`h-6 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono tabular-nums border rounded cursor-pointer whitespace-nowrap ${
              showCoverage
                ? 'bg-oz-success-soft text-oz-success-text border-oz-success-border'
                : 'bg-oz-surface text-oz-faint border-oz-border hover:text-oz-text'
            }`}
          >
            <Activity className="w-3 h-3" />
            Cov {elf.instructions.length ? coveragePercent.toFixed(1) + '%' : '—'}
          </TextButton>
          <TextButton
            type="button"
            onClick={() => setShowTraceDrawer((v) => !v)}
            title={tr("最近的停点与单步 PC，不含连续指令流")}
            className={`h-6 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono tabular-nums border rounded cursor-pointer whitespace-nowrap ${
              showTraceDrawer
                ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                : 'bg-oz-surface text-oz-muted border-oz-border hover:text-oz-text'
            }`}
          >
            <History className="w-3 h-3" />
            Trace ({traceHistory?.length ?? 0})
          </TextButton>
          <Input size="xs"
            type="text"
            value={jumpInput}
            onChange={(e) => setJumpInput(e.target.value)}
            placeholder={tr("跳转 0x...")}
            className="w-24"
          />
          <TextButton
            type="button"
            disabled={pc < 0}
            onClick={returnToPc}
            title={tr("定位到当前 PC")}
            className="h-6 px-2 inline-flex items-center gap-1 text-[11px] text-oz-secondary hover:text-oz-accent-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer whitespace-nowrap"
          >
            <Crosshair className="w-3 h-3" />
            PC
          </TextButton>
        </form>
      </div>

      {viewMode !== 'disassembly' && activeSourceFile?.version && activeSourceFile.version !== 'verified' && (
        <div className="px-3 py-1 text-xs text-oz-warning-text" role="status" data-source-version={activeSourceFile.version}>
          {activeSourceFile.name} · {activeSourceFile.version === 'mismatch' ? tr('源码与编译记录不一致，行号可能已变化。')
            : tr('源码时间与编译记录不符，请核对源码版本。')}
        </div>
      )}
      {viewMode !== 'disassembly' && !mappedHere && (
        <div className="px-3 py-1 text-xs text-oz-warning-text" role="status">
          {missingSource && <span className="break-all">
            {original && original !== missingSource ? original + ' → ' : ''}{missingSource} ·{' '}
            {locate && <TextButton className="underline mr-2" type="button" onClick={retry}>{tr('重试')}</TextButton>}
            {locate && <TextButton className="underline mr-2" type="button" onClick={asyncCallback(locate)}>
              {tr('定位源码目录')}
            </TextButton>}
          </span>}
          {missingSource ? reason
            : !elf.dwarfAddressLines?.length ? tr("当前 ELF 缺少源码行号信息。请加载带调试信息的 ELF（-g）。")
            : original ? tr('正在加载源码…') : tr('当前地址没有源码映射，显示反汇编。')}
        </div>
      )}
      {/* Source Path Breadcrumb Bar */}
      {viewMode === 'source' && activeSourceFile && (
        <div
          className={`${
            isCompact ? 'h-6 px-2.5 text-[10px]' : 'h-7 px-3 text-[11px]'
          } bg-oz-surface border-b border-oz-divider flex items-center justify-between gap-3 font-mono shrink-0`}
        >
          <div className="flex items-center gap-1.5 text-oz-muted truncate min-w-0">
            {(activeSourceFile.path || activeSourceFile.name)
              .split('/')
              .map((seg, idx, arr) => (
                <React.Fragment key={`${seg}-${idx}`}>
                  {idx > 0 && <span className="text-oz-faint">/</span>}
                  <span className={idx === arr.length - 1 ? 'text-oz-text font-medium' : ''}>
                    {seg}
                  </span>
                </React.Fragment>
              ))}
            <span className="text-oz-faint">·</span>
            <span className="text-oz-faint tabular-nums">{activeSourceFile.lines.length} {tr("行")}</span>
            {activeFileMappedCount > 0 && (
              <>
                <span className="text-oz-faint">·</span>
                <span className="text-oz-accent-text tabular-nums">
                  {activeFileMappedCount} {tr("行可下断点")}
                </span>
              </>
            )}
            {activeSourceFile.isLocalMounted && (
              <>
                <span className="text-oz-faint">·</span>
                <span className="text-oz-success-text">{tr("本地挂载")}</span>
              </>
            )}
          </div>

          {activeFileFirstMappedAddr !== null && (
            <TextButton
              type="button"
              onClick={() => {
                onChangeViewMode('mixed');
                onJumpToAddress(activeFileFirstMappedAddr);
              }}
              className="inline-flex items-center gap-1 text-oz-muted hover:text-oz-accent-text whitespace-nowrap shrink-0 cursor-pointer"
            >
              <SplitSquareHorizontal className="w-3 h-3" />
              <span>{tr("对照反汇编")}</span>
            </TextButton>
          )}
        </div>
      )}

      {/* Virtualized Code / Disassembly Viewport */}
      {viewMode === 'split' && activeSourceFile ? (
        <div data-code-split className="flex-1 flex min-h-0 overflow-hidden bg-oz-canvas">
          {/* Left Pane: Synchronized Source Code */}
          <div className="w-[48%] min-w-[240px] border-r border-oz-border flex flex-col min-h-0">
            <div className="h-6 px-2.5 bg-oz-surface border-b border-oz-divider flex items-center justify-between text-[10px] font-mono text-oz-muted shrink-0">
              <span className="truncate">{activeSourceFile.path || activeSourceFile.name}</span>
              <span className="text-oz-faint shrink-0">{tr("点击源码行联动右栏反汇编")}</span>
            </div>
            <VirtualList
              key={activeSourceFile.path || activeSourceFile.name}
              overscan={3}
              initialTop={offsets.get(activeSourceFile)}
              onViewportScroll={top => {
                offsets.set(activeSourceFile, top);
                cancelHoverInspect();
                setHoverCard(null);
              }}
              focusRevision={recenter}
              focusIndex={splitRow}
              items={activeSourceFile.lines}
              rowHeight={rowHeight}
              className={`flex-1 min-h-0 font-mono ${isCompact ? 'text-[11px]' : 'text-xs'}`}
              getKey={(ln) => ln.line}
              renderRow={(ln) => {
                const target = breakpointLine(activeSourceFile, ln);
                const firstAddr = target?.addresses[0];
                const bpAddr = target?.addresses.find(a => bpMap.has(a >>> 0)) ?? firstAddr;
                const lineTitle = target && target !== ln
                  ? tr("切换行断点") + " → " + target.line
                  : tr("切换行断点");
                const isPcLine = ln.addresses.some((a) => (a >>> 0) === (pc >>> 0));
                const isLinked = ln.addresses === linked;
                const bp = target === ln && bpAddr !== undefined ? bpMap.get(bpAddr >>> 0) : undefined;
                return (
                  <div
                    data-source-line={ln.line}
                    data-current={isPcLine}
                    onClick={() => {
                      if (ln.addresses.length > 0) {
                        onJumpToAddress(ln.addresses[0]! >>> 0);
                      }
                    }}
                    onContextMenu={(e) => {
                      if (firstAddr === undefined) return;
                      e.preventDefault();
                      setCtxMenu({
                        address: firstAddr >>> 0,
                        sourceLocation: `${activeSourceFile.name}:${target?.line}`, sourceFile: activeSourceFile,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                    className={`h-full w-max min-w-full grid grid-cols-[24px_38px_1fr] items-center px-2 cursor-pointer ${
                      isPcLine
                        ? 'bg-oz-accent-soft text-oz-text'
                        : isLinked
                        ? 'bg-oz-warning-soft/80 text-oz-text'
                        : 'hover:bg-oz-surface'
                    }`}
                  >
                    <TextButton
                      type="button"
                      disabled={firstAddr === undefined} title={lineTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (firstAddr !== undefined) {
                          onToggleBreakpoint(bpAddr ?? firstAddr, undefined, `${activeSourceFile.name}:${target?.line}`, activeSourceFile);
                        }
                      }}
                      className="flex items-center justify-center h-full cursor-pointer disabled:cursor-default"
                    >
                      {bp ? (
                        <span
                          className={`w-2 h-2 rounded-full ${
                            bp.enabled ? 'bg-oz-danger' : 'border border-oz-danger'
                          }`}
                        />
                      ) : isPcLine ? (
                        <ArrowRight className="w-3 h-3 text-oz-accent-text" />
                      ) : firstAddr !== undefined ? (
                        <span className="w-1.5 h-1.5 rounded-full bg-oz-border opacity-0 hover:opacity-100" />
                      ) : null}
                    </TextButton>
                    <TextButton type="button" disabled={firstAddr === undefined} title={lineTitle}
                      className="text-right pr-2 text-oz-faint select-none tabular-nums disabled:cursor-default"
                      onClick={e => {
                        e.stopPropagation();
                        if (firstAddr !== undefined) onToggleBreakpoint(bpAddr ?? firstAddr, undefined, `${activeSourceFile.name}:${target?.line}`, activeSourceFile);
                      }}>
                      {ln.line}
                    </TextButton>
                    <pre {...sourceActions} className="whitespace-pre">
                      <HighlightedLine text={ln.text} lang={activeSourceFile.language} />
                    </pre>
                  </div>
                );
              }}
            />
          </div>

          {/* Right Pane: Synchronized Virtualized Disassembly */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <div className="h-6 px-2.5 bg-oz-surface border-b border-oz-divider flex items-center justify-between text-[10px] font-mono text-oz-muted shrink-0">
              <span className="truncate mr-2">Disassembly ({elf.instructions.length.toLocaleString()} insns)</span>
              <span className="shrink-0 text-oz-accent-text tabular-nums">
                PC 0x{(pc >>> 0).toString(16).padStart(8, '0')}
              </span>
            </div>
            <div
              key={viewMode}
              ref={scrollContainerRef}
              onScroll={handleScroll}
              onFocusCapture={trackFocus}
              onBlurCapture={() => { focusedRow.current = null; }}
              className={`@container flex-1 overflow-auto font-mono ${
                isCompact ? 'text-[11px]' : 'text-xs'
              } bg-oz-canvas relative`}
            >
              <div style={{ height: `${totalCount * rowHeight}px` }}>
                {spacer}
                <div key="rows">
                  {flatDisasmRows.slice(startIdx, endIdx).map((row, i) => {
                    if (row.kind === 'symbol') {
                      return (
                        <div
                          key={slotKey(i)}
                          data-virtual-row={row.key}
                          style={{ height: `${rowHeight}px` }}
                          className="px-2.5 flex items-center gap-2 bg-oz-surface-alt border-y border-oz-divider text-oz-accent-text font-semibold truncate"
                        >
                          <span>&lt;{demangleCppSymbol(row.label)}&gt;:</span>
                        </div>
                      );
                    }
                    if (row.kind === 'source-banner') {
                      return (
                        <div
                          key={slotKey(i)}
                          data-virtual-row={row.key}
                          style={{ height: `${rowHeight}px` }}
                          className="px-2.5 flex items-center text-[10px] text-oz-code-src bg-oz-surface/40 truncate"
                        >
                          {row.file}:{row.line}
                        </div>
                      );
                    }
                    const inst = row.inst;
                    const addrU = inst.address >>> 0;
                    const isPc = ((addrU & ~1) >>> 0) === ((pc & ~1) >>> 0);
                    const isLinked = addr !== pc && (addrU === addr || linked?.includes(addrU));
                    const bp = bpMap.get(addrU);
                    return (
                      <div
                        key={slotKey(i)}
                        data-virtual-row={row.key}
                        style={{ height: `${rowHeight}px` }}
                        onClick={() => {
                          onJumpToAddress(addrU);
                          const location = sourceByAddress.get(addrU);
                          if (location) onSelectSourceFile(location.path, requestedMode);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setCtxMenu({
                            address: addrU,
                            label: inst.symbolLabel,
                            sourceLocation:
                              inst.sourceFile && inst.sourceLine
                                ? `${inst.sourceFile}:${inst.sourceLine}`
                                : undefined,
                            x: e.clientX,
                            y: e.clientY,
                          });
                        }}
                        className={`grid grid-cols-[22px_11ch_12ch_12ch_minmax(12ch,1fr)] @max-[410px]:grid-cols-[18px_11ch_10ch_minmax(10ch,1fr)] gap-x-1 whitespace-nowrap items-center px-2 tabular-nums ${
                          isPc
                            ? 'bg-oz-accent-soft text-oz-text font-medium'
                            : isLinked
                            ? 'bg-oz-warning-soft/80 text-oz-text'
                            : 'hover:bg-oz-surface'
                        }`}
                      >
                        <TextButton
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleBreakpoint(addrU, inst.symbolLabel);
                          }}
                          className="flex items-center justify-center h-full cursor-pointer"
                        >
                          {bp ? (
                            <span
                              className={`w-2 h-2 rounded-full ${
                                bp.enabled ? 'bg-oz-danger' : 'border border-oz-danger'
                              }`}
                            />
                          ) : isPc ? (
                            <ArrowRight className="w-3 h-3 text-oz-accent-text" />
                          ) : null}
                        </TextButton>
                        <span className="text-oz-accent-text">
                          0x{addrU.toString(16).padStart(8, '0')}
                        </span>
                        <span className="@max-[410px]:hidden text-oz-faint truncate">{inst.bytesHex}</span>
                        <span title={inst.mnemonic} className="text-oz-code-branch font-semibold truncate">
                          {inst.mnemonic}
                        </span>
                        <span title={inst.operands} className="text-oz-secondary truncate">{inst.operands}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : viewMode === 'source' && activeSourceFile ? (
        <div
          key={viewMode}
          ref={scrollContainerRef}
          data-code-viewport
          onScroll={handleScroll}
          onFocusCapture={trackFocus}
          onBlurCapture={() => { focusedRow.current = null; }}
          className={`flex-1 overflow-auto font-mono ${
            isCompact ? 'text-[11px]' : 'text-xs'
          } bg-oz-canvas relative`}
        >
          <div style={{ height: `${totalCount * rowHeight}px` }}>
            {spacer}
            <div key="rows">
              {activeSourceFile.lines.slice(startIdx, endIdx).map((ln) => {
                const target = breakpointLine(activeSourceFile, ln);
                const firstAddr = target?.addresses[0];
                const bpAddr = target?.addresses.find(a => bpMap.has(a >>> 0)) ?? firstAddr;
                const lineTitle = target && target !== ln
                  ? tr("切换行断点") + " → " + target.line
                  : tr("切换行断点");
                const isPcLine = ln.addresses.some((a) => (a >>> 0) === (pc >>> 0));
                const isFocusLine =
                  focusAddress !== null &&
                  !isPcLine &&
                  ln.addresses.some((a) => (a >>> 0) === (focusAddress >>> 0));
                const bp = target === ln && bpAddr !== undefined ? bpMap.get(bpAddr >>> 0) : undefined;
                const lineHits =
                  showCoverage && coverageMap && ln.addresses.length > 0
                    ? ln.addresses.reduce(
                        (sum, a) => sum + (coverageMap.get((a & ~1) >>> 0) ?? 0),
                        0
                      )
                    : 0;
                const covBorder =
                  showCoverage && ln.addresses.length > 0
                    ? lineHits > 0
                      ? 'border-l-2 border-l-oz-success'
                      : 'border-l-2 border-l-oz-danger/35'
                    : 'border-l-2 border-l-transparent';
                return (
                  <div
                    key={ln.line}
                    data-source-line={ln.line}
                    data-current={isPcLine}
                    style={{ height: `${rowHeight}px` }}
                    onContextMenu={(e) => {
                      if (firstAddr === undefined) return;
                      e.preventDefault();
                      setCtxMenu({
                        address: firstAddr >>> 0,
                        sourceLocation: `${activeSourceFile.name}:${target?.line}`, sourceFile: activeSourceFile,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                    className={`grid grid-cols-[26px_42px_1fr_auto] items-center px-2 ${covBorder} ${
                      isPcLine
                        ? 'bg-oz-accent-soft text-oz-text'
                        : isFocusLine
                        ? 'bg-oz-warning-soft text-oz-text'
                        : 'hover:bg-oz-surface'
                    }`}
                  >
                    <TextButton
                      type="button"
                      disabled={firstAddr === undefined}
                      title={target && target !== ln ? lineTitle :
                        firstAddr === undefined
                          ? tr("该行无映射机器指令")
                          : bp
                          ? tr("移除断点")
                          : `${tr("设置断点")} @ 0x${(firstAddr >>> 0).toString(16).padStart(8, '0')}`
                      }
                      onClick={() =>
                        firstAddr !== undefined &&
                        onToggleBreakpoint(
                          bpAddr ?? firstAddr,
                          undefined,
                          `${activeSourceFile.name}:${target?.line}`, activeSourceFile
                        )
                      }
                      className="w-6 h-full flex items-center justify-center relative cursor-pointer disabled:cursor-default"
                    >
                      {bp ? (
                        <span
                          className={`w-2.5 h-2.5 rounded-full ${
                            bp.enabled ? 'bg-oz-danger' : 'border border-oz-danger'
                          }`}
                        />
                      ) : firstAddr !== undefined ? (
                        <span className="w-2 h-2 rounded-full bg-oz-danger/0 hover:bg-oz-danger/45 transition-colors" />
                      ) : null}
                      {isPcLine && (
                        <ArrowRight className="w-3.5 h-3.5 text-oz-accent-text absolute -right-1" />
                      )}
                    </TextButton>
                    <TextButton type="button" disabled={firstAddr === undefined} title={lineTitle}
                      className="text-oz-faint text-right pr-3 select-none tabular-nums disabled:cursor-default"
                      onClick={e => {
                        e.stopPropagation();
                        if (firstAddr !== undefined) onToggleBreakpoint(bpAddr ?? firstAddr, undefined, `${activeSourceFile.name}:${target?.line}`, activeSourceFile);
                      }}>
                      {ln.line}
                    </TextButton>
                    <span
                      className="whitespace-pre truncate"
                      {...sourceActions}
                    >
                      <HighlightedLine text={ln.text} lang={activeSourceFile.language} />
                    </span>
                    {target === ln && firstAddr !== undefined ? (
                      <TextButton
                        type="button"
                        title={tr("在 Mixed 反汇编视图中定位该地址")}
                        onClick={() => {
                          onChangeViewMode('mixed');
                          onJumpToAddress(firstAddr);
                        }}
                        className="text-[11px] text-oz-faint hover:text-oz-accent-text pr-2 tabular-nums cursor-pointer"
                      >
                        0x{(firstAddr >>> 0).toString(16).padStart(8, '0')}
                      </TextButton>
                    ) : (
                      <span className="pr-2" />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div
          key={viewMode}
          ref={scrollContainerRef}
          data-code-viewport
          onScroll={handleScroll}
          onFocusCapture={trackFocus}
          onBlurCapture={() => { focusedRow.current = null; }}
          className="flex-1 overflow-auto bg-oz-canvas relative transform-gpu"
        >
          {flatDisasmRows.length === 0 ? (
            <div className="p-8 text-center text-sm text-oz-muted">
              {!elf.fileSize ? tr("请在顶部工具栏打开 ELF") : tr("当前 ELF 镜像中未发现可执行代码节区（SHF_EXECINSTR）。请切换至 ELF Inspector 查看节区与符号表。")}
            </div>
          ) : (
            <div style={{ height: `${totalCount * rowHeight + 16}px` }}>
              {spacer}
              <div key="rows">
                {flatDisasmRows.slice(startIdx, endIdx).map((row, i) => {
                  if (row.kind === 'symbol') {
                    const demangled = demangleCppSymbol(row.label);
                    return (
                      <div
                        key={slotKey(i)}
                        data-virtual-row={row.key}
                        style={{ height: `${rowHeight}px` }}
                        title={demangled !== row.label ? `${demangled}\nRaw: ${row.label}` : row.label}
                        className={`${
                          isCompact ? 'px-2.5 text-[11px]' : 'px-3 text-xs'
                        } font-mono font-semibold text-oz-accent-text bg-oz-surface-alt border-t border-oz-border flex items-center justify-between`}
                      >
                        <span className="truncate">&lt;{demangled}&gt;:</span>
                        <span className="text-[10px] font-normal text-oz-faint tabular-nums shrink-0">
                          0x{(row.address >>> 0).toString(16).padStart(8, '0')}
                        </span>
                      </div>
                    );
                  }

                  if (row.kind === 'source-banner') {
                    const location = sourceByAddress.get(row.address);
                    return (
                      <div
                        key={slotKey(i)}
                        data-virtual-row={row.key}
                        style={{ height: `${rowHeight}px` }}
                        className={`${
                          isCompact ? 'px-2.5 text-[11px] gap-2' : 'px-3 text-xs gap-3'
                        } bg-oz-surface border-y border-oz-divider font-mono flex items-center`}
                      >
                        <TextButton
                          type="button"
                          onClick={() => {
                            onJumpToAddress(row.address);
                            if (location) onSelectSourceFile(location.path);
                            else onChangeViewMode('source');
                          }}
                          data-source-address={row.address}
                          title={tr("在 Source 视图中打开该文件")}
                          className={`${
                            isCompact ? 'text-[10px] w-28' : 'text-[11px] w-36'
                          } text-left text-oz-faint hover:text-oz-accent-text shrink-0 truncate cursor-pointer`}
                        >
                          {row.file}:{row.line}
                        </TextButton>
                        <span {...sourceActions} className="text-oz-code-src whitespace-pre overflow-x-auto [scrollbar-width:none]">
                          <HighlightedLine text={location?.text ?? tr('源码未加载')} lang={fileByPath.get(location?.path ?? '')?.language ?? 'c'} />
                        </span>
                      </div>
                    );
                  }

                  const inst = row.inst;
                  const isPc = (inst.address >>> 0) === (pc >>> 0);
                  const isFocus =
                    focusAddress !== null &&
                    (inst.address >>> 0) === (focusAddress >>> 0) &&
                    !isPc;
                  const bp = bpMap.get(inst.address >>> 0);
                  const allowed =
                    !isRiscv || isInstructionAllowedBySubset(inst.isaExt, riscvSubset);

                  return (
                    <InstructionRow
                      key={slotKey(i)}
                      rowKey={row.key} inst={inst} isPc={isPc} isFocus={isFocus}
                      bp={bp} allowed={allowed} isCompact={isCompact} hasSource={hasSource}
                      hits={showCoverage && coverageMap ? coverageMap.get((inst.address & ~1) >>> 0) ?? 0 : undefined}
                      setCtxMenu={setCtxMenu} onToggleBreakpoint={onToggleBreakpoint}
                      onJumpToAddress={onJumpToAddress} onRunToAddress={onRunToAddress}
                      onSetPcHere={onSetPcHere} inspectTokenAtEvent={inspectTokenAtEvent}
                      cancelHoverInspect={leaveToken}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Collapsible Instruction Execution Trace Backtrack Drawer */}
      {showTraceDrawer && (
        <div className="h-32 bg-oz-panel border-t border-oz-border flex flex-col shrink-0">
          <div className="h-6 px-2.5 bg-oz-surface border-b border-oz-divider flex items-center justify-between text-[10px] font-mono">
            <span className="text-oz-text font-semibold">
              {tr("停点与单步 PC（最近")} {traceHistory?.length ?? 0} {tr("条)")}
            </span>
            <div className="flex items-center gap-2">
              {onClearCoverage && (
                <TextButton
                  type="button"
                  onClick={onClearCoverage}
                  className="inline-flex items-center gap-1 text-oz-muted hover:text-oz-text cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  {tr("清空覆盖率与轨迹")}
                </TextButton>
              )}
              <TextButton
                type="button"
                onClick={() => setShowTraceDrawer(false)}
                className="text-oz-faint hover:text-oz-text cursor-pointer"
              >
                <X className="w-3 h-3" />
              </TextButton>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto font-mono text-[11px] divide-y divide-oz-divider">
            {!traceHistory || traceHistory.length === 0 ? (
              <div className="h-full flex items-center justify-center text-oz-faint text-[11px]">
                {tr("运行或单步执行后将自动记录 PC 轨迹与覆盖率计数")}
              </div>
            ) : (
              [...traceHistory].reverse().slice(0, 80).map((tr) => (
                <TextButton
                  key={tr.seq}
                  type="button"
                  onClick={() => onJumpToAddress(tr.address)}
                  className="w-full px-2.5 py-0.5 text-left hover:bg-oz-surface flex items-center gap-3 tabular-nums cursor-pointer"
                >
                  <span className="text-oz-faint w-10 shrink-0">#{tr.seq}</span>
                  <span className="text-oz-accent-text w-20 shrink-0">
                    0x{(tr.address >>> 0).toString(16).padStart(8, '0')}
                  </span>
                  <span className="text-oz-text w-28 truncate shrink-0">
                    {tr.symbolName || '—'}
                  </span>
                  <span className="text-oz-code-branch font-semibold w-14 shrink-0">
                    {tr.mnemonic || ''}
                  </span>
                  <span className="text-oz-secondary truncate flex-1">{tr.operands || ''}</span>
                  <span className="text-oz-faint text-[10px] shrink-0">{tr.cycle} cyc</span>
                </TextButton>
              ))
            )}
          </div>
        </div>
      )}

      {/* Live Code Hover Inspect Popover */}
      {hoverCard && (
        <div
          style={{
            position: 'fixed',
            left: Math.max(4, Math.min(window.innerWidth - 312, hoverCard.x - 16)),
            top: hoverCard.y + 175 < window.innerHeight ? hoverCard.y + 12 : undefined,
            bottom: hoverCard.y + 175 >= window.innerHeight ? window.innerHeight - hoverCard.y + 12 : undefined,
            zIndex: 60,
          }}
          data-testid="source-hover"
          onMouseEnter={cancelHoverInspect}
          onMouseLeave={() => setHoverCard(null)}
          className="w-[304px] bg-oz-panel border border-oz-border-strong rounded shadow-xl px-2.5 py-2 font-mono text-[11px] space-y-1"
        >
          <div className="flex items-center justify-between gap-2">
            <span title={hoverCard.token} className="text-oz-accent-text font-semibold break-all line-clamp-2">{hoverCard.token}</span>
            <TextButton type="button" aria-label={tr("关闭变量预览")} onClick={() => setHoverCard(null)}
              className="text-oz-faint hover:text-oz-text cursor-pointer shrink-0">
              <X className="w-3 h-3" />
            </TextButton>
          </div>
          {hoverCard.result.typeName && (
            <div title={hoverCard.result.typeName} className="text-[10px] text-oz-muted truncate">{hoverCard.result.typeName}</div>
          )}
          <div className="text-oz-text font-semibold tabular-nums break-all">
            {hoverCard.result.formatted}
            {hoverCard.result.hex && hoverCard.result.hex !== hoverCard.result.formatted &&
              <span className="ml-2 text-oz-muted font-normal">{hoverCard.result.hex}</span>}
          </div>
          {hoverCard.result.origin && <div className="text-oz-muted truncate">{hoverCard.result.origin}</div>}
          {!hoverCard.result.unavailable && <div className="flex items-center justify-between text-[10px] text-oz-muted pt-0.5 border-t border-oz-divider">
            <span>
              {hoverCard.result.readOnly ? tr("只读") : hoverCard.result.address !== undefined
                ? `@ 0x${(hoverCard.result.address >>> 0).toString(16).padStart(8, '0')}`
                : tr("寄存器值")}
            </span>
            {hoverCard.result.pin && onAddEvaluatedWatch && (
              <TextButton
                type="button"
                onClick={() => {
                  const pin = hoverCard.result.pin!;
                  onAddEvaluatedWatch(pin.name, pin.address, pin.type);
                  setHoverCard(null);
                }}
                title={hoverCard.result.pin.name}
                className="text-oz-accent-text hover:underline cursor-pointer max-w-[60%] truncate"
              >
                + {hoverCard.result.pin.name !== hoverCard.token ? hoverCard.result.pin.name + ' ' : ''}{tr("加入 Watch")}
              </TextButton>
            )}
          </div>}
        </div>
      )}
      {/* Right-Click Context Menu: Run to Cursor / Set Next Statement */}
      {ctxMenu && (
        <div
          style={{ ...contextMenuPosition(ctxMenu), zIndex: 70 }}
          onClick={(e) => e.stopPropagation()}
          className="w-52 bg-oz-panel border border-oz-border-strong rounded shadow-xl py-1 text-xs font-mono"
        >
          <div className="px-2.5 py-1 text-[10px] text-oz-faint border-b border-oz-divider">
            0x{(ctxMenu.address >>> 0).toString(16).padStart(8, '0')}
            {ctxMenu.sourceLocation ? ` · ${ctxMenu.sourceLocation}` : ''}
          </div>
          {ctxMenu.sourceLocation && (
            <TextButton type="button" className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface"
              onClick={() => { navigate({ address: ctxMenu.address, mode: 'disassembly' }); setCtxMenu(null); }}>
              {tr("查看反汇编")}
            </TextButton>
          )}
          {onRunToAddress && (
            <TextButton
              type="button"
              onClick={() => {
                onRunToAddress(ctxMenu.address);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
            >
              <Play className="w-3 h-3 text-oz-success-text" />
              {tr("运行到此行 (Run to Cursor)")}
            </TextButton>
          )}
          {onSetPcHere && (
            <TextButton
              type="button"
              onClick={() => {
                onSetPcHere(ctxMenu.address);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
            >
              <CornerRightDown className="w-3 h-3 text-oz-warning-text" />
              {tr("设为下一条指令 (Set PC)")}
            </TextButton>
          )}
          <TextButton
            type="button"
            onClick={() => {
              onToggleBreakpoint(ctxMenu.address, ctxMenu.label, ctxMenu.sourceLocation, ctxMenu.sourceFile);
              setCtxMenu(null);
            }}
            className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
          >
            <span className="w-2.5 h-2.5 rounded-full bg-oz-danger inline-block ml-0.5" />
            {tr("切换断点 (Toggle BP)")}
          </TextButton>
          {onJumpToMemory && (
            <TextButton
              type="button"
              onClick={() => {
                onJumpToMemory(ctxMenu.address);
                setCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-secondary hover:bg-oz-surface flex items-center gap-2 cursor-pointer border-t border-oz-divider mt-0.5 pt-1.5"
            >
              <Crosshair className="w-3 h-3 text-oz-accent-text" />
              {tr("在内存视图中查看")}
            </TextButton>
          )}
        </div>
      )}
    </section>
  );
};


type InstructionMenu = {
  address: number;
  label?: string;
  sourceLocation?: string;
  sourceFile?: SourceFile;
  x: number;
  y: number;
};

type InstructionRowProps = Pick<CodeDisasmViewProps,
  'onToggleBreakpoint' | 'onJumpToAddress' | 'onRunToAddress' | 'onSetPcHere'
> & {
  rowKey: string;
  inst: DisasmInstruction;
  isPc: boolean;
  isFocus: boolean;
  bp?: Breakpoint;
  allowed: boolean;
  isCompact: boolean;
  hasSource: boolean;
  hits?: number;
  setCtxMenu: (menu: InstructionMenu) => void;
  inspectTokenAtEvent: (token: string, event: React.MouseEvent) => void;
  cancelHoverInspect: () => void;
};

const runIcon = <Play className="w-3 h-3 hidden group-hover:block group-focus-within:block" />;
const setPcIcon = <CornerRightDown className="w-3 h-3 hidden group-hover:block group-focus-within:block" />;

// Pass each row's hit count by value. The coverage map itself mutates in place.
const InstructionRow = React.memo(function InstructionRow({
  rowKey, inst, isPc, isFocus, bp, allowed, isCompact, hasSource, hits,
  setCtxMenu, onToggleBreakpoint, onJumpToAddress, onRunToAddress, onSetPcHere,
  inspectTokenAtEvent, cancelHoverInspect,
}: InstructionRowProps) {
  const tr = useWorkspaceText();
  const rowHeight = isCompact ? 20 : 24;
  return (
    <div
      data-virtual-row={rowKey}
      data-instruction-address={inst.address}
      aria-current={isPc ? "step" : undefined}
      style={{ height: rowHeight }}
      onContextMenu={(e) => {
        e.preventDefault();
        setCtxMenu({
          address: inst.address >>> 0,
          label: inst.symbolLabel,
          sourceLocation: inst.sourceFile
            ? `${inst.sourceFile}:${inst.sourceLine}`
            : undefined,
          x: e.clientX,
          y: e.clientY,
        });
      }}
      className={`group flex whitespace-nowrap ${
        isCompact
          ? 'px-1.5 text-[11px]'
          : 'px-2 text-xs'
      } items-center font-mono ${
        isPc
          ? 'bg-oz-accent-soft text-oz-text'
          : isFocus
          ? 'bg-oz-warning-soft text-oz-text'
          : !allowed
          ? 'bg-oz-warning-soft hover:opacity-95'
          : 'hover:bg-oz-surface'
      }`}
    >
      {/* Breakpoint Gutter + PC Arrow */}
      <TextButton
        type="button"
        title={bp ? tr("移除断点") : tr("设置断点")}
        onClick={() =>
          onToggleBreakpoint(
            inst.address,
            inst.symbolLabel,
            inst.sourceFile ? `${inst.sourceFile}:${inst.sourceLine}` : undefined
          )
        }
        className={`w-5 shrink-0 h-full flex items-center justify-center relative cursor-pointer ${isCompact ? 'mr-1' : 'mr-2'}`}
      >
        {bp ? (
          <span
            className={`${isCompact ? 'w-2 h-2' : 'w-2.5 h-2.5'} rounded-full ${
              bp.enabled
                ? 'bg-oz-danger'
                : 'border border-oz-danger bg-transparent'
            }`}
          />
        ) : (
          <span className="w-2 h-2 rounded-full bg-oz-danger/0 hover:bg-oz-danger/45 transition-colors" />
        )}
        {isPc && (
          <ArrowRight
            className={`${
              isCompact ? 'w-3 h-3' : 'w-3.5 h-3.5'
            } text-oz-accent-text absolute -right-1`}
          />
        )}
      </TextButton>

      {/* Address */}
      <span
        className={`tabular-nums shrink-0 ${isCompact ? 'w-[82px]' : 'w-[92px]'} ${
          isPc ? 'text-oz-accent-text font-semibold' : 'text-oz-faint'
        }`}
      >
        0x{(inst.address >>> 0).toString(16).padStart(8, '0')}
      </span>

      {/* Machine Code Hex Bytes */}
      <span className={`text-oz-faint text-[11px] tracking-tight truncate pr-2 tabular-nums shrink-0 ${isCompact ? 'w-[88px]' : 'w-[104px]'}`}>
        {inst.bytesHex}
      </span>

      {/* Mnemonic */}
      <span
        title={inst.mnemonic}
        className={`font-semibold truncate pr-2 shrink-0 ${isCompact ? 'w-[78px]' : 'w-[92px]'} ${
          !allowed
            ? 'text-oz-warning-text'
            : inst.branchTarget !== undefined
            ? 'text-oz-code-branch'
            : 'text-oz-text'
        }`}
      >
        {inst.mnemonic}
      </span>

      {/* Operands */}
      <div title={inst.operands} className="truncate flex flex-1 items-center gap-2 min-w-0">
        {inst.branchTarget !== undefined ? (
          <TextButton
            type="button"
            onClick={() => onJumpToAddress(inst.branchTarget!)}
            className="text-left text-oz-accent-text hover:underline truncate cursor-pointer"
          >
            {inst.operands}
          </TextButton>
        ) : (
          <span
            className="text-oz-secondary truncate"
            onMouseOver={(e) => {
              const m = inst.operands.match(/\b([rRxXaAsStT]\d+|sp|lr|pc|ra|gp|tp|fp|[A-Za-z_][A-Za-z0-9_]{2,})\b/);
              if (m) inspectTokenAtEvent(m[1]!, e);
            }}
            onMouseOut={cancelHoverInspect}
          >
            {inst.operands}
          </span>
        )}
        {inst.comment && (
          <span className="text-oz-faint text-[11px] truncate">{inst.comment}</span>
        )}
        {!hasSource && inst.sourceFile && inst.sourceLine && (
          <span className="text-oz-faint text-[10px] truncate">
            {inst.sourceFile.split('/').pop()}:{inst.sourceLine}
          </span>
        )}
      </div>

      {/* Coverage Hit Count + Quiet Unboxed ISA Metadata + Hover Run-to-Cursor */}
      <div className="pl-2 pr-1 text-[11px] flex items-center gap-1.5 shrink-0">
        {hits !== undefined && (
          <span
            title={hits > 0 ? `${tr("已执行")} × ${hits}` : tr("尚未执行")}
            className={`text-[10px] font-mono tabular-nums px-1 rounded-xs ${
              hits > 0
                ? 'bg-oz-success-soft text-oz-success-text'
                : 'text-oz-faint/45'
            }`}
          >
            {hits > 0 ? `×${hits}` : '·'}
          </span>
        )}
        {onRunToAddress && !isPc && (
          <TextButton
            type="button"
            title={tr("运行到此指令 (Run to Cursor)")}
            onClick={() => onRunToAddress(inst.address >>> 0)}
            className="w-3 h-3 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 text-oz-success-text hover:opacity-100 transition-opacity cursor-pointer"
          >
            {runIcon}
          </TextButton>
        )}
        {onSetPcHere && !isPc && (
          <TextButton
            type="button"
            title={tr("强制将 PC 设为此指令 (Set Next Statement)")}
            onClick={() => onSetPcHere(inst.address >>> 0)}
            className="w-3 h-3 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 text-oz-warning-text hover:opacity-100 transition-opacity cursor-pointer"
          >
            {setPcIcon}
          </TextButton>
        )}
        {!allowed && (
          <span className="inline-flex items-center gap-1 text-oz-warning-text">
            <AlertTriangle className="w-3 h-3" />
            {tr("超出子集")}
          </span>
        )}
        {inst.isaExt && (
          <span
            className={
              !allowed ? 'text-oz-warning-text font-medium' : 'text-oz-faint'
            }
          >
            {inst.isaExt}
          </span>
        )}
      </div>
    </div>
  );
});
