// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import {
  getBrowserSourceRevision,
  listBrowserSourceRoots,
  pickBrowserDirectoryRoot,
  removeBrowserSourceRoot,
  subscribeBrowserSourceRoots,
  supportsDirectoryPicker,
} from '../engine/browserSourceFs';
import { pickSourceDirectory } from '../engine/workspaceFiles';
import { useFirmwareStore } from '../stores/useFirmwareStore';
import { entryArguments } from '../engine/sourceInspection';
import { useSessionStore } from '../stores/useSessionStore';
import { cortexPointFailure, cortexPointProfile } from '../engine/targetProfile';
import { useDebugStore } from '../stores/useDebugStore';
import { useWorkspaceText } from '../i18n';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Search,
  Plus,
  Trash2,
  Eye,
  Crosshair,
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  FileCode2,
  FileText,
  FolderUp,
  RotateCcw,
  ChevronsDownUp,
  ChevronsUpDown,
  X,
} from 'lucide-react';
import {
  Breakpoint,
  ElfSymbol,
  SourceFile,
  SourcePathRule,
  StackFrame,
  UiDensity,
  Watchpoint,
} from '../types/debugger';
import { demangleCppSymbol } from '../engine/demangler';

interface LeftSidebarProps {
  sourceFiles: SourceFile[];
  selectedSourcePath: string | null;
  pcFiles: ReadonlySet<SourceFile>;
  tab: LeftTab;
  onSelectTab: (tab: LeftTab) => void;
  hasLocalMountedFiles: boolean;
  symbols: ElfSymbol[];
  breakpoints: Breakpoint[];
  watchpoints: Watchpoint[];
  stackFrames: StackFrame[];
  selectedFrame?: StackFrame | null;
  onSelectFrame?: (frame: StackFrame) => void;
  architecture: string;
  density: UiDensity;
  widthPx?: number;
  fillContainer?: boolean;
  inspectedTaskName?: string | null;
  pathRules?: SourcePathRule[];
  onClearInspectedTask?: () => void;
  onSelectSourceFile: (path: string) => void;
  onOpenFolder: (input: HTMLInputElement | null) => void;
  onMountLocalFolder: (files: FileList) => void;
  onClearLocalFolder: () => void;
  onAddPathRule?: (fromPrefix: string, toPrefix: string) => void;
  onRemovePathRule?: (id: string) => void;
  onJumpToAddress: (addr: number, isData?: boolean) => void;
  onAddWatchSymbol: (sym: ElfSymbol) => void;
  onToggleBreakpointEnabled: (id: string) => void;
  onSetBreakpointCondition?: (id: string, condition: string) => void;
  onSetBreakpointRules?: (
    id: string,
    rules: { condition?: string; hitCondition?: string; logMessage?: string }
  ) => void;
  onResetBreakpointHits?: () => void;
  onDeleteBreakpoint: (id: string) => void;
  onAddBreakpointByAddress: (addr: number) => void;
  onAddWatchpoint: (addr: number, size: number, access: 'write' | 'read' | 'rw') => void;
  onToggleWatchpoint: (id: string) => void;
  onDeleteWatchpoint: (id: string) => void;
}

export type LeftTab = 'files' | 'symbols' | 'breakpoints' | 'callstack';

interface TreeFolderNode {
  kind: 'folder';
  name: string;
  path: string;
  children: TreeNode[];
  fileCount: number;
}

interface TreeFileNode {
  kind: 'file';
  name: string;
  path: string;
  file: SourceFile;
  bpCount: number;
  mappedLineCount: number;
}

type TreeNode = TreeFolderNode | TreeFileNode;

function containsPc(node: TreeNode, files: ReadonlySet<SourceFile>): boolean {
  return node.kind === 'file'
    ? files.has(node.file)
    : node.children.some(child => containsPc(child, files));
}

function getFileKey(sf: SourceFile): string {
  return sf.path || sf.name;
}

function buildDirectoryTree(
  files: SourceFile[],
  bpAddrSet: Set<number>
): { roots: TreeNode[]; allFolderPaths: string[] } {
  const allFolderPaths: string[] = [];

  interface MutableFolder {
    name: string;
    path: string;
    folders: Map<string, MutableFolder>;
    files: TreeFileNode[];
  }

  const root: MutableFolder = {
    name: '',
    path: '',
    folders: new Map(),
    files: [],
  };

  for (const sf of files) {
    const fullPath = getFileKey(sf).replace(/^\/+/, '');
    const parts = fullPath.split('/').filter(Boolean);
    const fileName = parts[parts.length - 1] || sf.name;
    let curr = root;
    let prefix = '';

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let next = curr.folders.get(seg);
      if (!next) {
        next = { name: seg, path: prefix, folders: new Map(), files: [] };
        curr.folders.set(seg, next);
        allFolderPaths.push(prefix);
      }
      curr = next;
    }

    let bpCount = 0;
    let mappedLineCount = 0;
    for (const ln of sf.lines) {
      if (ln.addresses.length > 0) {
        mappedLineCount++;
        if (bpAddrSet.has(ln.addresses[0]! >>> 0)) bpCount++;
      }
    }

    curr.files.push({
      kind: 'file',
      name: fileName,
      path: getFileKey(sf),
      file: sf,
      bpCount,
      mappedLineCount,
    });
  }

  const finalize = (folder: MutableFolder): TreeNode[] => {
    const folderNodes: TreeFolderNode[] = Array.from(folder.folders.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((sub) => {
        let compact = sub;
        const names = [sub.name];
        while (!compact.files.length && compact.folders.size === 1) {
          compact = [...compact.folders.values()][0]!;
          names.push(compact.name);
        }
        const children = finalize(compact);
        const fileCount = children.reduce(
          (acc, n) => acc + (n.kind === 'folder' ? n.fileCount : 1),
          0
        );
        return {
          kind: 'folder',
          name: names.join('/'),
          path: sub.path,
          children,
          fileCount,
        };
      });

    const fileNodes = [...folder.files].sort((a, b) => a.name.localeCompare(b.name));
    return [...folderNodes, ...fileNodes];
  };

  return { roots: finalize(root), allFolderPaths };
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  sourceFiles,
  selectedSourcePath,
  pcFiles, tab, onSelectTab,
  hasLocalMountedFiles,
  symbols,
  breakpoints,
  watchpoints,
  stackFrames, selectedFrame, onSelectFrame,
  architecture,
  density,
  widthPx,
  fillContainer = false,
  inspectedTaskName,
  pathRules = [],
  onClearInspectedTask,
  onSelectSourceFile,
  onOpenFolder,
  onMountLocalFolder,
  onClearLocalFolder,
  onAddPathRule,
  onRemovePathRule,
  onJumpToAddress,
  onAddWatchSymbol,
  onToggleBreakpointEnabled,
  onSetBreakpointCondition,
  onSetBreakpointRules,
  onResetBreakpointHits,
  onDeleteBreakpoint,
  onAddBreakpointByAddress,
  onAddWatchpoint,
  onToggleWatchpoint,
  onDeleteWatchpoint,
}) => {
  const tr = useWorkspaceText();
  const pointState = (sync: 'pending' | 'unknown' | undefined) => sync === 'pending'
    ? tr('等待探针确认') : sync === 'unknown' ? tr('未确认移除，请重试') : '';
  const policy = useDebugStore(s => s.breakpointPolicy);
  const chipId = useSessionStore(s => s.selectedChipId);
  const cortexPoints = cortexPointProfile(chipId);
  const unavailable = !cortexPoints && cortexPointFailure(chipId);
  const remote = useDebugStore(s => s.gdbPoints);
  const sharedCode = new Set<string>();
  const sharedData = new Map<string, number>();
  const code = remote.filter(([kind, addr]) => {
    if (kind >= 2) return false;
    const match = breakpoints.find(bp => bp.enabled && bp.address === addr);
    if (match) sharedCode.add(match.id);
    return !match;
  });
  const data = remote.filter(([kind, addr, size]) => {
    if (kind < 2) return false;
    const match = watchpoints.find(w => w.enabled && w.address === addr &&
      w.size === size && w.access === ['write','read','rw'][kind - 2]);
    if (match) sharedData.set(match.id, kind);
    return !match;
  });
  const remoteRow = ([kind, addr, size]: [number, number, number]) => (
    <div key={`gdb-${kind}-${addr}-${size}`} data-gdb-point={kind}
      className="flex items-center gap-2 px-2.5 h-7 font-mono text-[11px] whitespace-nowrap">
      <span className="text-oz-accent-text">GDB</span>
      <span className="text-oz-text">0x{addr.toString(16).padStart(8,'0')}</span>
      <span className="text-oz-muted">{['BP','HW','W','R','R/W'][kind]} {size}B</span>
    </div>
  );
  const isCompact = density === 'compact';
  const [fileQuery, setFileQuery] = useState('');
  const [showPathMap, setShowPathMap] = useState(false);
  const missingPaths = useFirmwareStore(s => s.missingPaths);
  const desktopIndex = useFirmwareStore(s => s.elf.nativeImageId);
  const browserSourceRev = useSyncExternalStore(
    subscribeBrowserSourceRoots,
    getBrowserSourceRevision,
    getBrowserSourceRevision,
  );
  const browserRoots = useMemo(
    () => (void browserSourceRev, listBrowserSourceRoots()),
    [browserSourceRev],
  );
  const addSearchRoot = async () => {
    if (desktopIndex) {
      const root = await pickSourceDirectory();
      const fw = useFirmwareStore.getState();
      if (!root || fw.elf.nativeImageId !== desktopIndex) return;
      fw.setPathRules(prev => prev.some(r => r.search && r.toPrefix === root) ? prev :
        [...prev, { id: 'dir-' + Date.now(), search: true, fromPrefix: '', toPrefix: root }]);
      return;
    }
    if (supportsDirectoryPicker()) {
      const mounted = await pickBrowserDirectoryRoot();
      if (mounted) useFirmwareStore.setState({ missingPaths: new Set() });
      return;
    }
    folderInputRef.current?.click();
  };
  const [fromPrefixInput, setFromPrefixInput] = useState('');
  const [toPrefixInput, setToPrefixInput] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [symFilter, setSymFilter] = useState<'ALL' | 'FUNC' | 'OBJECT'>('ALL');
  const [bpAddrInput, setBpAddrInput] = useState('');
  const [editingCondBpId, setEditingCondBpId] = useState<string | null>(null);
  const [condDraft, setCondDraft] = useState('');
  const [hitCondDraft, setHitCondDraft] = useState('');
  const [logMsgDraft, setLogMsgDraft] = useState('');
  const [wpAddrInput, setWpAddrInput] = useState('');
  const [wpSize, setWpSize] = useState(4);
  const [wpAccess, setWpAccess] = useState<'write' | 'read' | 'rw'>('write');
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Virtualized Symbols list state (handles 50,000+ symbols at 60 FPS)
  const symScrollRef = useRef<HTMLDivElement | null>(null);
  const [symScrollTop, setSymScrollTop] = useState(0);
  const [symViewportH, setSymViewportH] = useState(460);
  const symRowH = isCompact ? 26 : 44;

  useEffect(() => {
    const el = symScrollRef.current;
    if (!el || tab !== 'symbols') return;
    setSymViewportH(el.clientHeight || 460);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.height > 0) setSymViewportH(entry.contentRect.height);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [tab]);

  const bpAddrSet = useMemo(() => {
    const s = new Set<number>();
    for (const bp of breakpoints) {
      if (bp.enabled) s.add(bp.address >>> 0);
    }
    return s;
  }, [breakpoints]);

  const filteredSourceFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return sourceFiles;
    return sourceFiles.filter((sf) => {
      const p = getFileKey(sf).toLowerCase();
      return p.includes(q) || sf.name.toLowerCase().includes(q);
    });
  }, [sourceFiles, fileQuery]);

  const { roots: fileTreeRoots, allFolderPaths } = useMemo(
    () => buildDirectoryTree(filteredSourceFiles, bpAddrSet),
    [filteredSourceFiles, bpAddrSet]
  );

  const allCollapsed =
    allFolderPaths.length > 0 && allFolderPaths.every((p) => collapsedFolders.has(p));

  const toggleFolder = (folderPath: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  const toggleAllFolders = () => {
    if (allCollapsed) {
      setCollapsedFolders(new Set());
    } else {
      setCollapsedFolders(new Set(allFolderPaths));
    }
  };

  const filteredSymbols = useMemo(() => {
    const q = query.trim().toLowerCase();
    return symbols.filter((s) => {
      if (symFilter === 'FUNC' && s.type !== 'FUNC') return false;
      if (symFilter === 'OBJECT' && s.type !== 'OBJECT') return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.value.toString(16).toLowerCase().includes(q) ||
        s.sectionName.toLowerCase().includes(q)
      );
    });
  }, [symbols, query, symFilter]);

  const handleAddBp = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = bpAddrInput.trim().replace(/^0x/i, '');
    const parsed = parseInt(cleaned, 16);
    if (!Number.isNaN(parsed) && parsed > 0) {
      onAddBreakpointByAddress(parsed >>> 0);
      setBpAddrInput('');
    }
  };

  const handleAddWp = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = wpAddrInput.trim().replace(/^0x/i, '');
    const parsed = parseInt(cleaned, 16);
    if (!Number.isNaN(parsed) && parsed > 0) {
      onAddWatchpoint(parsed >>> 0, wpSize, wpAccess);
      setWpAddrInput('');
    }
  };

  const renderTreeNodes = (nodes: TreeNode[], depth: number): React.ReactNode => {
    const isSearching = fileQuery.trim().length > 0;
    return nodes.map((node) => {
      const indentPx = 8 + depth * (isCompact ? 12 : 14);
      if (node.kind === 'folder') {
        const isOpen = isSearching || !collapsedFolders.has(node.path);
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              title={node.name}
              onClick={() => toggleFolder(node.path)}
              style={{ paddingLeft: `${indentPx}px` }}
              className={`w-full pr-2 ${
                isCompact ? 'py-1 text-[11px]' : 'py-1.5 text-xs'
              } flex items-center justify-between gap-1.5 text-left hover:bg-oz-surface transition-colors cursor-pointer select-none`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                {isOpen ? (
                  <ChevronDown className="w-3 h-3 text-oz-faint shrink-0" />
                ) : (
                  <ChevronRight className="w-3 h-3 text-oz-faint shrink-0" />
                )}
                {isOpen ? (
                  <FolderOpen className="w-3.5 h-3.5 text-oz-warning-text shrink-0" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-oz-warning-text shrink-0" />
                )}
                <span className="font-mono text-oz-text truncate">{node.name}</span>
              </span>
              <span className="text-[10px] font-mono tabular-nums text-oz-faint shrink-0 flex items-center gap-1">
                {!isOpen && containsPc(node, pcFiles) && (
                  <span className="text-oz-accent-text font-semibold">PC</span>
                )}
                <span>{node.fileCount}</span>
              </span>
            </button>
            {isOpen && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const isSelected = selectedSourcePath === node.path;
      const isCodeFile =
        node.file.language === 'c' ||
        node.file.language === 'h' ||
        node.file.language === 'asm';
      const iconColor =
        node.file.language === 'c'
          ? 'text-oz-accent-text'
          : node.file.language === 'h'
          ? 'text-oz-code-branch'
          : node.file.language === 'asm'
          ? 'text-oz-warning-text'
          : 'text-oz-muted';

      return (
        <button
          key={`file:${node.path}`}
          type="button"
          data-source-path={node.path}
          data-indexed={node.file.indexedAddress !== undefined}
          title={node.file.indexedAddress !== undefined ? node.path + ' · DWARF' : `${node.path} · ${node.file.lines.length} ${tr('行')}${
            node.mappedLineCount > 0 ? ` · ${node.mappedLineCount} ${tr('行关联反汇编')}` : ''
          }`}
          onClick={() => onSelectSourceFile(node.path)}
          style={{ paddingLeft: `${indentPx + 14}px` }}
          className={`w-full pr-2 ${
            isCompact ? 'py-1 text-[11px]' : 'py-1.5 text-xs'
          } flex items-center justify-between gap-1.5 text-left transition-colors cursor-pointer ${
            isSelected
              ? 'bg-oz-accent-soft text-oz-text font-medium'
              : 'hover:bg-oz-surface text-oz-secondary hover:text-oz-text'
          }`}
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {isCodeFile ? (
              <FileCode2 className={`w-3.5 h-3.5 shrink-0 ${iconColor}`} />
            ) : (
              <FileText className={`w-3.5 h-3.5 shrink-0 ${iconColor}`} />
            )}
            <span className="font-mono truncate">{node.name}</span>
          </span>
          <span className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums shrink-0">
            {node.file.indexedAddress !== undefined && missingPaths.has(node.path) ? <span className="text-oz-warning-text">{tr('缺失')}</span>
              : node.file.indexedAddress !== undefined ? <span title={tr('按需加载')}>DWARF</span>
              : node.file.fromDwarf && (node.file.disk?.resolvedPath !== node.path || pathRules.some(r =>
                !r.search && r.toPrefix && node.path.startsWith(r.toPrefix))) ? <span>{tr('已映射')}</span> : null}
            {node.file.version && node.file.version !== 'verified' &&
              <span className="text-oz-warning-text" title={tr('请核对源码版本')}>⚠</span>}
            {node.bpCount > 0 && (
              <span className="text-oz-danger-text font-semibold" title={`${node.bpCount} ${tr('个断点')}`}>
                ●{node.bpCount}
              </span>
            )}
            {containsPc(node, pcFiles) && (
              <span className="text-oz-accent-text font-semibold" title={tr("当前 PC 所在文件")}>
                PC
              </span>
            )}
          </span>
        </button>
      );
    });
  };

  return (
    <aside
      style={!fillContainer && widthPx ? { width: `${widthPx}px` } : undefined}
      className={`${
        fillContainer
          ? 'w-full h-full flex-1'
          : widthPx
          ? 'border-r border-oz-border shrink-0'
          : `${isCompact ? 'w-[204px]' : 'w-[220px]'} border-r border-oz-border shrink-0`
      } bg-oz-panel flex flex-col min-h-0 min-w-0`}
    >
      {/* Hidden local source directory picker */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onMountLocalFolder(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {/* Tab Strip */}
      <div
        className={`${
          isCompact ? 'min-h-8 p-1' : 'min-h-9 p-1.5'
        } border-b border-oz-border flex flex-wrap items-center gap-0.5 shrink-0`}
      >
        {(
          [
            { id: 'files', label: `Files`, count: sourceFiles.length },
            { id: 'symbols', label: `Symbols`, count: symbols.length },
            { id: 'breakpoints', label: `BP/WP`, count: breakpoints.length + watchpoints.length + code.length + data.length },
            { id: 'callstack', label: 'Stack', count: null },
          ] as Array<{ id: LeftTab; label: string; count: number | null }>
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelectTab(t.id)}
            className={`px-1.5 py-0.5 ${
              isCompact ? 'text-[11px]' : 'text-xs'
            } font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer inline-flex items-center gap-1 ${
              tab === t.id
                ? 'bg-oz-elevated text-oz-accent-text'
                : 'text-oz-muted hover:text-oz-text'
            }`}
          >
            <span>{t.label}</span>
            {t.count !== null && (
              <span className="min-w-[4ch] text-right font-mono text-[10px] text-oz-faint tabular-nums">
                {t.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Tab 0: Files Directory Tree */}
      {tab === 'files' && (
        <div className="flex flex-col flex-1 min-h-0">
          <div
            className={`${
              isCompact ? 'p-1.5 space-y-1.5' : 'p-2.5 space-y-2'
            } border-b border-oz-border shrink-0`}
          >
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-oz-faint absolute left-2 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder={tr("检索源码文件或目录...")}
                className={`w-full ${
                  isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
                } pl-7 pr-6 bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded focus:border-oz-accent`}
              />
              {fileQuery && (
                <button
                  type="button"
                  aria-label={tr("清除搜索")}
                  onClick={() => setFileQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-oz-faint hover:text-oz-text cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-1">
              <button
                type="button"
                title={tr("打开本地源码目录")}
                onClick={() => onOpenFolder(folderInputRef.current)}
                className={`flex-1 min-w-0 ${
                  isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
                } px-1 inline-flex items-center justify-center gap-1 font-medium text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded transition-colors whitespace-nowrap cursor-pointer`}
              >
                <FolderUp className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                <span className="truncate">{tr("打开本地源码目录")}</span>
              </button>
              <button
                type="button"
                title={tr("卸载已挂载的本地目录")}
                aria-label={tr("卸载已挂载的本地目录")}
                disabled={!hasLocalMountedFiles}
                onClick={onClearLocalFolder}
                className={`${
                  isCompact ? 'h-6 w-6' : 'h-7 w-7'
                } inline-flex items-center justify-center text-oz-muted enabled:hover:text-oz-danger-text bg-oz-canvas border border-oz-border rounded enabled:cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0`}
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title={allCollapsed ? tr("展开全部目录") : tr("折叠全部目录")}
                onClick={toggleAllFolders}
                className={`${
                  isCompact ? 'h-6 w-6' : 'h-7 w-7'
                } inline-flex items-center justify-center text-oz-muted hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer shrink-0`}
              >
                {allCollapsed ? (
                  <ChevronsUpDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronsDownUp className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto py-1">
            {fileTreeRoots.length === 0 ? (
              <div className="p-4 text-center space-y-2.5">
                <div className="text-xs text-oz-faint leading-relaxed">
                  {fileQuery
                    ? tr("未找到匹配的源码文件")
                    : tr("打开本地源码目录，或在代码区点击“+ 源码”选择文件。")}
                </div>
                {!fileQuery && (
                  <button
                    type="button"
                    onClick={() => onOpenFolder(folderInputRef.current)}
                    className="px-3 py-1.5 text-xs font-medium text-oz-on-accent bg-oz-accent hover:bg-oz-accent-hover rounded cursor-pointer"
                  >
                    {tr("选择源码目录")}
                  </button>
                )}
              </div>
            ) : (
              renderTreeNodes(fileTreeRoots, 0)
            )}
          </div>

          <div className="border-t border-oz-border bg-oz-surface shrink-0">
            <div className="px-2.5 py-1.5 text-[10px] font-mono text-oz-faint flex items-center justify-between tabular-nums">
              <button
                type="button"
                onClick={() => setShowPathMap((v) => !v)}
                className="text-oz-muted hover:text-oz-accent-text cursor-pointer"
                title={tr("配置 DWARF 编译路径到本地源码目录的映射前缀")}
              >
                {tr("路径映射 (")}{pathRules.length}) {showPathMap ? '▾' : '▸'}
              </button>
              <span>{sourceFiles.length} files</span>
            </div>
            {showPathMap && onAddPathRule && (
              <div className="px-2 pb-2 space-y-1.5 border-t border-oz-divider pt-1.5 font-mono text-[10px]">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (fromPrefixInput.trim() && toPrefixInput.trim()) {
                      onAddPathRule(fromPrefixInput.trim(), toPrefixInput.trim());
                      setFromPrefixInput('');
                      setToPrefixInput('');
                    }
                  }}
                  className="space-y-1"
                >
                  <input
                    type="text"
                    value={fromPrefixInput}
                    onChange={(e) => setFromPrefixInput(e.target.value)}
                    placeholder={tr("ELF 路径前缀 (如 /ci/build/)")}
                    className="w-full h-5 px-1.5 bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                  />
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={toPrefixInput}
                      onChange={(e) => setToPrefixInput(e.target.value)}
                      placeholder={tr("本地映射前缀 (如 src/)")}
                      className="flex-1 min-w-0 h-5 px-1.5 bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                    />
                    <button
                      type="submit"
                      className="h-5 px-1.5 bg-oz-elevated text-oz-text border border-oz-border-strong rounded cursor-pointer shrink-0"
                    >
                      {tr("添加")}
                    </button>
                  </div>
                </form>
                <p className="text-oz-muted">{tr('按列表顺序匹配，优先使用第一条命中的目录映射。')}</p>
                <button type="button" className="text-oz-accent-text cursor-pointer"
                  onClick={asyncCallback(addSearchRoot)}>{tr('添加源码搜索目录')}</button>
                {browserRoots.map((root) => (
                  <div
                    key={root.id}
                    className="flex items-center justify-between gap-1 px-1.5 py-0.5 bg-oz-canvas border border-oz-divider rounded"
                  >
                    <span className="truncate text-oz-success-text" title={root.name}>
                      {tr('已挂载目录')} → {root.name}
                      {root.fileCount ? ` (${root.fileCount})` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeBrowserSourceRoot(root.id)}
                      className="text-oz-faint hover:text-oz-danger-text cursor-pointer shrink-0"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
                {pathRules.map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between gap-1 px-1.5 py-0.5 bg-oz-canvas border border-oz-divider rounded"
                  >
                    <span className="truncate text-oz-secondary" title={`${r.fromPrefix} -> ${r.toPrefix}`}>
                      {r.search ? tr('搜索目录') : r.fromPrefix} → {r.toPrefix}
                    </span>
                    {onRemovePathRule && (
                      <button
                        type="button"
                        onClick={() => onRemovePathRule(r.id)}
                        className="text-oz-faint hover:text-oz-danger-text cursor-pointer shrink-0"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 1: Symbols */}
      {tab === 'symbols' && (
        <div className="flex flex-col flex-1 min-h-0">
          <div
            className={`${
              isCompact ? 'p-1.5 space-y-1.5' : 'p-2.5 space-y-2'
            } border-b border-oz-border shrink-0`}
          >
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-oz-faint absolute left-2 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr("检索符号名或十六进制地址...")}
                className={`w-full ${
                  isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
                } pl-7 pr-2 bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded focus:border-oz-accent`}
              />
            </div>
            <div className="flex items-center gap-1 p-0.5 bg-oz-canvas rounded border border-oz-border">
              {(['ALL', 'FUNC', 'OBJECT'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setSymFilter(f)}
                  className={`flex-1 ${
                    isCompact ? 'py-0.5 text-[10px]' : 'py-1 text-[11px]'
                  } font-medium rounded transition-colors cursor-pointer ${
                    symFilter === f
                      ? 'bg-oz-elevated text-oz-text'
                      : 'text-oz-muted hover:text-oz-text'
                  }`}
                >
                  {f === 'ALL' ? tr("全部") : f === 'FUNC' ? tr("函数") : tr("变量")}
                </button>
              ))}
            </div>
          </div>

          <div
            ref={symScrollRef}
            onScroll={(e) => setSymScrollTop(e.currentTarget.scrollTop)}
            className="flex-1 overflow-y-auto"
          >
            {filteredSymbols.length === 0 ? (
              <div className="p-4 text-xs text-oz-faint text-center">{tr("无匹配符号")}</div>
            ) : (
              (() => {
                const totalH = filteredSymbols.length * symRowH;
                const overscan = 15;
                const startIdx = Math.max(0, Math.floor(symScrollTop / symRowH) - overscan);
                const endIdx = Math.min(
                  filteredSymbols.length,
                  Math.ceil((symScrollTop + symViewportH) / symRowH) + overscan
                );
                const visibleSyms = filteredSymbols.slice(startIdx, endIdx);
                return (
                  <div style={{ height: `${totalH}px`, position: 'relative' }}>
                    <div
                      style={{
                        transform: `translateY(${startIdx * symRowH}px)`,
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                      }}
                      className="divide-y divide-oz-divider"
                    >
                      {visibleSyms.map((sym) => {
                        const cleanAddr =
                          architecture === 'ARM_CORTEX_M' && sym.type === 'FUNC'
                            ? (sym.value & ~1) >>> 0
                            : sym.value >>> 0;
                        const isObj = sym.type === 'OBJECT';
                        const hexAddr = cleanAddr.toString(16).padStart(8, '0');
                        const displayName = demangleCppSymbol(sym.name);
                        return (
                          <div
                            key={`${sym.index}-${sym.name}`}
                            style={{ height: `${symRowH}px` }}
                            title={`${displayName}${displayName !== sym.name ? `\nRaw: ${sym.name}` : ''} · 0x${hexAddr} · ${sym.type} · ${sym.size}B · ${sym.sectionName}`}
                            className={`group ${
                              isCompact ? 'px-2' : 'px-2.5'
                            } hover:bg-oz-surface flex items-center justify-between gap-1.5 transition-colors`}
                          >
                            <button
                              type="button"
                              onClick={() => onJumpToAddress(cleanAddr, isObj)}
                              className="text-left min-w-0 flex-1 cursor-pointer"
                            >
                              {isCompact ? (
                                <div className="flex items-center justify-between gap-1.5 font-mono text-[11px] leading-[17px]">
                                  <div className="flex items-center gap-1 min-w-0">
                                    <span
                                      className={`text-[10px] shrink-0 font-semibold ${
                                        isObj ? 'text-oz-warning-text' : 'text-oz-accent-text'
                                      }`}
                                    >
                                      {isObj ? 'V' : 'F'}
                                    </span>
                                    <span className="text-oz-text truncate group-hover:text-oz-accent-text">
                                      {displayName}
                                    </span>
                                  </div>
                                  <span className="text-[10px] text-oz-faint tabular-nums shrink-0 group-hover:hidden">
                                    {hexAddr}
                                  </span>
                                </div>
                              ) : (
                                <>
                                  <div className="text-xs font-mono text-oz-text truncate group-hover:text-oz-accent-text">
                                    {displayName}
                                  </div>
                                  <div className="text-[11px] font-mono text-oz-faint flex items-center gap-1.5 mt-0.5">
                                    <span>0x{hexAddr}</span>
                                    <span aria-hidden="true">·</span>
                                    <span className={isObj ? 'text-oz-warning-text' : 'text-oz-accent-text'}>
                                      {sym.type}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span>{sym.size}B</span>
                                  </div>
                                </>
                              )}
                            </button>
                            <div
                              className={`items-center gap-0.5 shrink-0 ${
                                isCompact ? 'hidden group-hover:flex' : 'flex opacity-75 group-hover:opacity-100'
                              }`}
                            >
                              {isObj && (
                                <button
                                  type="button"
                                  title={tr("添加到 Live Watch")}
                                  onClick={() => onAddWatchSymbol(sym)}
                                  className="p-0.5 text-oz-muted hover:text-oz-warning-text hover:bg-oz-elevated rounded cursor-pointer"
                                >
                                  <Eye className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                title={isObj ? tr("在内存 Hex 中定位") : tr("在反汇编中定位")}
                                onClick={() => onJumpToAddress(cleanAddr, isObj)}
                                className="p-0.5 text-oz-muted hover:text-oz-accent-text hover:bg-oz-elevated rounded cursor-pointer"
                              >
                                <Crosshair className="w-3 h-3" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()
            )}
          </div>
          <div className="px-2.5 py-1 border-t border-oz-border bg-oz-surface text-[10px] font-mono text-oz-faint flex items-center justify-between shrink-0 tabular-nums">
            <span>{tr("虚拟滚动 · 60 FPS")}</span>
            <span>{filteredSymbols.length.toLocaleString()} / {symbols.length.toLocaleString()}</span>
          </div>
        </div>
      )}

      {/* Tab 2: Breakpoints */}
      {tab === 'breakpoints' && (
        <div className="flex flex-col flex-1 min-h-0">
          <label className="px-2 py-1 flex items-center justify-between gap-2 text-xs">
            {tr('新断点策略')}
            <select aria-label="Breakpoint policy" value={policy}
              className="bg-oz-canvas border border-oz-border rounded p-1"
              onChange={e => useDebugStore.setState({ breakpointPolicy: e.target.value as Breakpoint['type'] })}>
              <option value="Auto">Auto</option>
              <option value="HW">Hardware</option>
              <option value="SW">Software</option>
            </select>
          </label>
          {policy !== 'HW' && <div className="px-2 pb-1 text-xs text-oz-warning-text">
            {policy === 'Auto' && (unavailable || cortexPoints?.generic)
              ? tr('Auto 仅使用硬件断点。')
              : unavailable || <>
                {policy === 'Auto' && tr('硬件资源用尽时使用 Flash 软件断点。')}
                {cortexPoints?.generic && tr('通用 Flashloader 可能改变时钟和看门狗状态，请确认芯片和 Flash 区域。')}
                {tr('继续运行会擦写 Flash，暂停时可能保留补丁。请正常断开调试后再断电。')}
              </>}
          </div>}
          <form
            onSubmit={handleAddBp}
            className={`${isCompact ? 'p-1.5' : 'p-2.5'} border-b border-oz-border flex gap-1.5 shrink-0`}
          >
            <input
              type="text"
              value={bpAddrInput}
              onChange={(e) => setBpAddrInput(e.target.value)}
              placeholder={tr("断点地址 0x2000001c")}
              className={`flex-1 ${
                isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
              } px-2 font-mono bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded`}
            />
            <button
              type="submit"
              className={`${
                isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
              } px-2 inline-flex items-center gap-1 text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong rounded cursor-pointer shrink-0`}
            >
              <Plus className="w-3 h-3" />
              {tr("添加")}
            </button>
          </form>

          <div className="flex-1 overflow-y-auto divide-y divide-oz-divider">
            <div className="px-2.5 py-1 bg-oz-surface-alt text-[10px] font-mono text-oz-muted uppercase tracking-wider flex items-center justify-between gap-2">
              <span>Code Breakpoints ({breakpoints.length + code.length})</span>
              {onResetBreakpointHits && breakpoints.some((b) => b.hitCount > 0) && (
                <button
                  type="button"
                  onClick={onResetBreakpointHits}
                  className="text-[10px] normal-case text-oz-faint hover:text-oz-accent-text cursor-pointer"
                  title={tr("清零所有断点命中计数")}
                >
                  {tr("清零计数")}
                </button>
              )}
            </div>
            {code.map(remoteRow)}
            {breakpoints.length + code.length === 0 ? (
              <div className="p-2.5 text-[11px] text-oz-faint leading-relaxed">
                {tr("暂无代码断点。点击代码行号槽或在上方输入地址添加断点。")}
              </div>
            ) : (
              breakpoints.map((bp) => {
                const isEditingCond = editingCondBpId === bp.id;
                const hasRules = Boolean(bp.condition || bp.hitCondition || bp.logMessage);
                return (
                  <div
                    key={bp.id} data-gdb-point={sharedCode.has(bp.id) ? 1 : undefined}
                    className={`${
                      isCompact ? 'px-2 py-1.5' : 'px-2.5 py-2'
                    } hover:bg-oz-surface space-y-1`}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <div className="flex items-start gap-1.5 min-w-0">
                        <input
                          type="checkbox"
                          aria-label={tr('断点') + ' 0x' + bp.address.toString(16) + ' ' + pointState(bp.sync)}
                          disabled={bp.unresolved || bp.sync === 'pending'}
                          checked={bp.enabled}
                          onChange={() => onToggleBreakpointEnabled(bp.id)}
                          className="mt-0.5 accent-oz-danger cursor-pointer"
                        />
                        <button
                          type="button"
                          disabled={bp.unresolved}
                          title={bp.unresolved ? tr('源码位置无法确定，请重新设置断点') : [bp.address, ...bp.extraAddresses ?? []].map(a => '0x' + a.toString(16)).join(', ')}
                          onClick={() => onJumpToAddress(bp.address, false)}
                          className="text-left min-w-0 cursor-pointer"
                        >
                          <div
                            className={`${isCompact ? 'text-[11px]' : 'text-xs'} font-mono ${
                              bp.enabled ? 'text-oz-text' : 'text-oz-faint line-through'
                            }`}
                          >
                            {bp.sync && <span title={pointState(bp.sync)} className="text-oz-warning-text">{bp.sync === 'pending' ? '… ' : '? '}</span>}
                            {sharedCode.has(bp.id) && <span className="text-oz-accent-text">GDB · </span>}
                            0x{(bp.address >>> 0).toString(16).padStart(8, '0')}
                          </div>
                          <div className="text-[10px] font-mono text-oz-faint truncate tabular-nums">
                            {bp.sourceAnchor ? bp.sourceLocation : bp.symbolName ? demangleCppSymbol(bp.symbolName) : bp.sourceLocation ?? 'Code'}
                            {bp.unresolved ? ' · ' + tr('待解析') : bp.extraAddresses?.length ? ' · ' + (bp.extraAddresses.length + 1) + ' ' + tr('个地址') : ''} · {bp.type} · #{bp.hitCount}
                          </div>
                        </button>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {(onSetBreakpointRules || onSetBreakpointCondition) && (
                          <button
                            type="button"
                            title={tr("编辑条件表达式 / 命中计数门控 / 非停机 Logpoint")}
                            onClick={() => {
                              if (isEditingCond) {
                                setEditingCondBpId(null);
                              } else {
                                setEditingCondBpId(bp.id);
                                setCondDraft(bp.condition ?? '');
                                setHitCondDraft(bp.hitCondition ?? '');
                                setLogMsgDraft(bp.logMessage ?? '');
                              }
                            }}
                            className={`px-1 py-0.5 text-[9px] font-mono rounded cursor-pointer ${
                              hasRules
                                ? 'text-oz-warning-text bg-oz-warning-soft'
                                : 'text-oz-faint hover:text-oz-accent-text'
                            }`}
                          >
                            {bp.logMessage ? 'log' : bp.hitCondition ? 'hit' : 'if'}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={tr("删除断点")}
                          onClick={() => onDeleteBreakpoint(bp.id)}
                          className="p-0.5 text-oz-faint hover:text-oz-danger-text rounded cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    {hasRules && !isEditingCond && (
                      <div className="pl-5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-mono">
                        {bp.condition && (
                          <span className="text-oz-warning-text truncate max-w-full">
                            if ({bp.condition})
                          </span>
                        )}
                        {bp.hitCondition && (
                          <span className="text-oz-accent-text">
                            hit {bp.hitCondition}
                          </span>
                        )}
                        {bp.logMessage && (
                          <span className="text-oz-success-text truncate max-w-full">
                            log "{bp.logMessage}"
                          </span>
                        )}
                      </div>
                    )}
                    {isEditingCond && (onSetBreakpointRules || onSetBreakpointCondition) && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (onSetBreakpointRules) {
                            onSetBreakpointRules(bp.id, {
                              condition: condDraft.trim() || undefined,
                              hitCondition: hitCondDraft.trim() || undefined,
                              logMessage: logMsgDraft.trim() || undefined,
                            });
                          } else if (onSetBreakpointCondition) {
                            onSetBreakpointCondition(bp.id, condDraft.trim());
                          }
                          setEditingCondBpId(null);
                        }}
                        className="pl-5 space-y-1 pt-0.5"
                      >
                        <div className="flex items-center gap-1">
                          <span className="w-7 text-[9px] font-mono text-oz-faint shrink-0">if</span>
                          <input
                            autoFocus
                            type="text"
                            value={condDraft}
                            onChange={(e) => setCondDraft(e.target.value)}
                            placeholder="g_pid_ctx.output > 20 || R0 == 0"
                            className="flex-1 min-w-0 h-5 px-1.5 text-[10px] font-mono bg-oz-canvas text-oz-warning-text placeholder:text-oz-faint border border-oz-border rounded"
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="w-7 text-[9px] font-mono text-oz-faint shrink-0">hit</span>
                          <input
                            type="text"
                            value={hitCondDraft}
                            onChange={(e) => setHitCondDraft(e.target.value)}
                            placeholder=">= 10 / == 5 / % 10 == 0"
                            className="flex-1 min-w-0 h-5 px-1.5 text-[10px] font-mono bg-oz-canvas text-oz-accent-text placeholder:text-oz-faint border border-oz-border rounded"
                          />
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="w-7 text-[9px] font-mono text-oz-faint shrink-0">log</span>
                          <input
                            type="text"
                            value={logMsgDraft}
                            onChange={(e) => setLogMsgDraft(e.target.value)}
                            placeholder={tr("非停机日志: #{hit} r0={R0}")}
                            className="flex-1 min-w-0 h-5 px-1.5 text-[10px] font-mono bg-oz-canvas text-oz-success-text placeholder:text-oz-faint border border-oz-border rounded"
                          />
                          <button
                            type="submit"
                            className="h-5 px-1.5 text-[10px] font-mono bg-oz-elevated text-oz-text border border-oz-border-strong rounded cursor-pointer shrink-0"
                          >
                            {tr("存")}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })
            )}

            {/* Data Watchpoints (Arm DWT Comparator / RISC-V Trigger CSR) */}
            <div className="px-2.5 py-1 bg-oz-surface-alt text-[10px] font-mono text-oz-muted uppercase tracking-wider flex items-center justify-between">
              <span>Data Watchpoints ({watchpoints.length + data.length})</span>
              <span className="text-oz-faint">
                {architecture === 'RISCV_RV32' ? 'Trigger CSR' : 'CoreSight DWT'}
              </span>
            </div>
            <form
              onSubmit={handleAddWp}
              className="p-2 bg-oz-canvas/60 space-y-1.5"
            >
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={wpAddrInput}
                  onChange={(e) => setWpAddrInput(e.target.value)}
                  placeholder={tr("数据地址 0x20000004")}
                  className="flex-1 min-w-0 h-6 px-1.5 text-[11px] font-mono bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                />
                <button
                  type="submit"
                  className="h-6 px-2 inline-flex items-center gap-0.5 text-[11px] text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong rounded cursor-pointer shrink-0"
                >
                  <Plus className="w-3 h-3" />
                  WP
                </button>
              </div>
              <div className="flex items-center gap-1 text-[10px] font-mono">
                <select
                  aria-label={tr("Watchpoint 宽度")}
                  value={wpSize}
                  onChange={(e) => setWpSize(Number(e.target.value))}
                  className="flex-1 h-5 px-1 bg-oz-canvas text-oz-secondary border border-oz-border rounded"
                >
                  <option value={1}>1B (Byte)</option>
                  <option value={2}>2B (Half)</option>
                  <option value={4}>4B (Word)</option>
                  {architecture === 'ARM_CORTEX_M' && Array.from({ length: 13 }, (_, i) => 8 << i).map(bytes =>
                    <option key={bytes} value={bytes}>{bytes} B</option>)}
                </select>
                <select
                  aria-label={tr("Watchpoint 触发方式")}
                  value={wpAccess}
                  onChange={(e) => setWpAccess(e.target.value as 'write' | 'read' | 'rw')}
                  className="flex-1 h-5 px-1 bg-oz-canvas text-oz-secondary border border-oz-border rounded"
                >
                  <option value="write">{tr("Write 写")}</option>
                  <option value="read">{tr("Read 读")}</option>
                  <option value="rw">{tr("R/W 读写")}</option>
                </select>
              </div>
            </form>
            {data.map(remoteRow)}
            {watchpoints.length + data.length === 0 ? (
              <div className="p-2.5 text-[11px] text-oz-faint leading-relaxed">
                {tr("暂无数据观察点。用于捕获越界写、野指针踩踏 SRAM 变量。")}
              </div>
            ) : (
              watchpoints.map((wp) => (
                <div
                  key={wp.id} data-gdb-point={sharedData.get(wp.id)}
                  className={`${
                    isCompact ? 'px-2 py-1.5' : 'px-2.5 py-2'
                  } hover:bg-oz-surface flex items-start justify-between gap-1.5`}
                >
                  <div className="flex items-start gap-1.5 min-w-0">
                    <input
                      type="checkbox"
                      aria-label={tr('观察点') + ' 0x' + wp.address.toString(16) + ' ' + pointState(wp.sync)}
                      disabled={wp.sync === 'pending'}
                      checked={wp.enabled}
                      onChange={() => onToggleWatchpoint(wp.id)}
                      className="mt-0.5 accent-oz-warning cursor-pointer"
                    />
                    <button
                      type="button"
                      onClick={() => onJumpToAddress(wp.address, true)}
                      className="text-left min-w-0 cursor-pointer"
                    >
                      <div
                        className={`${isCompact ? 'text-[11px]' : 'text-xs'} font-mono ${
                          wp.enabled ? 'text-oz-warning-text' : 'text-oz-faint line-through'
                        }`}
                      >
                        {wp.sync && <span title={pointState(wp.sync)} className="text-oz-warning-text">{wp.sync === 'pending' ? '… ' : '? '}</span>}
                        {sharedData.has(wp.id) && <span className="text-oz-accent-text">GDB · </span>}
                        0x{(wp.address >>> 0).toString(16).padStart(8, '0')}
                      </div>
                      <div className="text-[10px] font-mono text-oz-faint truncate">
                        Slot {wp.slot} · {wp.size}B · {wp.access.toUpperCase()}
                        {wp.label ? ` · ${wp.label}` : ''}
                      </div>
                    </button>
                  </div>
                  <button
                    type="button"
                    aria-label={tr("删除观察点")}
                    onClick={() => onDeleteWatchpoint(wp.id)}
                    className="p-0.5 text-oz-faint hover:text-oz-danger-text rounded cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Tab 3: Call Stack */}
      {tab === 'callstack' && (
        <div className="flex-1 flex flex-col min-h-0">
          {inspectedTaskName && (
            <div className="px-2 py-1 bg-oz-accent-soft border-b border-oz-accent-border flex items-center justify-between gap-2 text-[10px] font-mono shrink-0">
              <span className="text-oz-accent-text font-semibold truncate">
                RTOS Thread: {inspectedTaskName}
              </span>
              {onClearInspectedTask && (
                <button
                  type="button"
                  onClick={onClearInspectedTask}
                  className="text-oz-muted hover:text-oz-text cursor-pointer shrink-0"
                >
                  {tr("当前 CPU")}
                </button>
              )}
            </div>
          )}
          <StackList frames={stackFrames}>
            {stackFrames.map((frame) => (
              <li key={frame.level}>
                <button
                  type="button"
                  aria-pressed={frame === (selectedFrame ?? stackFrames[0])}
                  onClick={() => onSelectFrame ? onSelectFrame(frame) : onJumpToAddress(frame.address, false)}
                  className={`w-full text-left aria-pressed:bg-oz-accent-soft ${
                    isCompact ? 'px-2 py-1.5' : 'px-3 py-2.5'
                  } hover:bg-oz-surface transition-colors cursor-pointer`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className={`${
                        isCompact ? 'text-[11px]' : 'text-xs'
                      } font-mono text-oz-accent-text font-medium truncate`}
                    >
                      #{frame.level} {frame.interrupt !== undefined && <span className="text-oz-warning-text">IRQ {frame.interrupt} · </span>}{demangleCppSymbol(frame.functionName)}()
                    </span>
                    <span className="text-[10px] font-mono text-oz-faint shrink-0 tabular-nums">
                      0x{(frame.address >>> 0).toString(16).padStart(8, '0')}
                    </span>
                  </div>
                  {frame.inlineCalls?.map((call, index) => (
                    <div key={index} data-inline-call={call.name}
                      className="mt-1 flex min-w-0 items-baseline gap-1 text-[10px] font-mono text-oz-muted">
                      <span className="shrink-0 text-oz-faint">{tr('内联')}</span>
                      <span className="truncate" title={call.name}>{demangleCppSymbol(call.name)}()</span>
                      {call.callLine != null && <span className="ml-auto max-w-[50%] truncate">
                        {call.callFile || frame.sourceFile}:{call.callLine}
                      </span>}
                    </div>
                  ))}
                  <EntryArguments frame={frame} />
                  {frame.argsSummary && (
                    <div className="text-[10px] font-mono text-oz-muted truncate mt-0.5">
                      {frame.argsSummary}
                    </div>
                  )}
                  <div className="text-[10px] font-mono text-oz-faint mt-0.5 tabular-nums">
                    SP 0x{(frame.sp >>> 0).toString(16).padStart(8, '0')}
                    {frame.sourceFile ? ` · ${frame.sourceFile}:${frame.sourceLine}` : ''}
                  </div>
                </button>
              </li>
            ))}
          </StackList>
        </div>
      )}
    </aside>
  );
};

// WebKitGTK can queue an AT-SPI caret update for the old child offsets.
// Clear only the list's collapsed caret before React mutates the frame rows.
export function clearStackCaret(list: HTMLElement, selection: Selection | null) {
  if (selection?.isCollapsed && selection.anchorNode && list.contains(selection.anchorNode))
    selection.removeAllRanges();
}

class StackList extends React.Component<React.PropsWithChildren<{ frames: StackFrame[] }>> {
  private list = React.createRef<HTMLOListElement>();

  getSnapshotBeforeUpdate(prev: Readonly<{ frames: StackFrame[] }>) {
    const list = this.list.current;
    if (list && prev.frames !== this.props.frames)
      clearStackCaret(list, list.ownerDocument.getSelection());
    return null;
  }

  componentDidUpdate() {
    // React requires this lifecycle when getSnapshotBeforeUpdate is used.
  }

  render() {
    return (
      <ol ref={this.list} role="list" className="flex-1 overflow-y-auto divide-y divide-oz-divider">
        {this.props.children}
      </ol>
    );
  }
}

function EntryArguments({ frame }: { frame: StackFrame }) {
  const tr = useWorkspaceText();
  const args = entryArguments(frame);
  if (!args) return null;
  return (
    <div data-entry-args={frame.level} title={args} className="text-[10px] font-mono text-oz-muted truncate mt-0.5">
      {tr('入口值')} · {args}
    </div>
  );
}
