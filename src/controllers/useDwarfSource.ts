// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  getBrowserSourceRevision,
  hasBrowserSourceRoots,
  pickBrowserDirectoryRoot,
  readBrowserDwarfSource,
  registerBrowserFileList,
  subscribeBrowserSourceRoots,
  supportsDirectoryPicker,
} from '../engine/browserSourceFs';
import { sourceCandidates, sourcePath } from '../engine/sourcePaths';
import { sourceIndex } from '../engine/sourceIndex';
import { dwarfSourceAccess, pickSourceDirectory, readDwarfSource } from '../engine/workspaceFiles';
import { useWorkspaceText } from '../i18n';
import { sourceText } from '../engine/sourceText';
import { useFirmwareStore } from '../stores/useFirmwareStore';
import type { CodeViewMode, ParsedElfImage, SourceFile } from '../types/debugger';

type Row = { kind: 'inst'; inst: { address: number } } | { kind: 'symbol' | 'source-banner'; address: number };

function pickFallbackBrowserFolder(hintOriginalPath?: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(false);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('webkitdirectory', '');
    input.onchange = () => {
      if (input.files && input.files.length > 0) {
        resolve(Boolean(registerBrowserFileList(input.files, hintOriginalPath)));
      } else {
        resolve(false);
      }
    };
    input.click();
  });
}

export function useDwarfSource(
  elf: ParsedElfImage, mode: CodeViewMode, address: number, files: SourceFile[],
  mapped: Map<number, { path: string }>, rows: Row[], start: number, end: number,
) {
  const rules = useFirmwareStore(s => s.pathRules);
  const parsing = useFirmwareStore(s => s.isParsingElf);
  const access = dwarfSourceAccess(elf.nativeImageId);
  const tr = useWorkspaceText();
  const browserSourceRev = useSyncExternalStore(
    subscribeBrowserSourceRoots,
    getBrowserSourceRevision,
    getBrowserSourceRevision,
  );
  const { originalAt: index, resolve, counts } = sourceIndex(elf, rules);
  const [revision, retry] = React.useReducer(n => n + 1, 0);
  const pending = useMemo(() => new Map<string, Promise<SourceFile>>(), [elf, rules, browserSourceRev]);
  const [failure, setFailure] = useState<{ path: string; reason: string }>();
  const missing = failure?.path;
  useEffect(() => {
    setFailure(undefined);
    if (parsing) return;
    if (mode === 'disassembly') {
      pending.clear();
      return;
    }
    const visible = new Set<string>();
    const wanted = new Map<string, number>();
    const request = (pc: number) => {
      const raw = index.get(pc);
      const path = raw && resolve(raw);
      if (path) visible.add(path);
      if (path && !mapped.has(pc) && !wanted.has(path)) wanted.set(path, pc);
    };
    request(address);
    if (mode === 'mixed') {
      for (const row of rows.slice(start, end)) request(row.kind === 'inst' ? row.inst.address : row.address);
    }
    if (!wanted.size) return;
    const original = index.get(address);
    const current = original && resolve(original);
    const selected = useFirmwareStore.getState().selectedSourcePath;
    let cancelled = false;
    const hasBrowserRoots = access === 'browser' && hasBrowserSourceRoots();
    for (const [path, pc] of wanted) {
      if (files.some(f => f.path === path)) {
        if (path === current) setFailure({ path, reason: '源码行号超出文件范围，请检查源码版本' });
        continue;
      }
      if (access === 'missing-index' || (access === 'browser' && !hasBrowserRoots)) {
        if (path === current) {
          setFailure({
            path,
            reason: access === 'missing-index'
              ? tr('桌面调试索引未加载，请重新打开 ELF 文件。')
              : tr('请点击「定位源码目录」授权浏览器读取本地源码。'),
          });
        }
        continue;
      }
      let job = pending.get(path);
      if (!job) {
        const raw = index.get(pc)!;
        const unique = counts.get(path.split('/').pop()!) === 1;
        const candidates = sourceCandidates(raw, path, rules, unique);
        if (access === 'native' && elf.nativeImageId) {
          job = readDwarfSource(
            elf.nativeImageId,
            pc,
            candidates,
            elf.disk?.id,
            path === sourcePath(raw),
          ).then(sourceText);
        } else {
          job = readBrowserDwarfSource(raw, candidates, unique).then((file) => {
            if (!file) {
              throw new Error('在已挂载目录中未找到该源码文件，请点击「定位源码目录」挂载对应目录或配置路径映射');
            }
            return sourceText(file);
          });
        }
        pending.set(path, job);
        const cleanup = () => { if (pending.get(path) === job) pending.delete(path); };
        job.then(cleanup, cleanup);
      }
      void job.then(file => {
        const fw = useFirmwareStore.getState();
        if (cancelled || fw.pathRules !== rules || fw.elf !== elf || fw.codeViewMode !== mode || fw.isParsingElf ||
            fw.localSourceFiles.some(f => f.path === path)) return;
        const missingPaths = new Set(fw.missingPaths);
        missingPaths.delete(path);
        const focus = current === path && mode !== 'mixed' && fw.selectedSourcePath === selected;
        const keep = new Set([...visible, ...fw.openSourcePaths, fw.selectedSourcePath]);
        const auto = fw.localSourceFiles.filter(f => f.fromDwarf);
        const victims = new Set(auto.filter(f => !keep.has(f.path ?? f.name))
          .slice(0, Math.max(0, auto.length - 31)).map(f => f.path));

        useFirmwareStore.setState({
          missingPaths,
          localSourceFiles: [...fw.localSourceFiles.filter(f => !f.fromDwarf || !victims.has(f.path)), { ...file, fromDwarf: true }],
          ...(focus && { selectedSourcePath: path }),
        });
      }).catch(error => {
        const fw = useFirmwareStore.getState();
        if (cancelled || fw.elf !== elf || fw.pathRules !== rules) return;
        if (!fw.missingPaths.has(path)) {
          useFirmwareStore.setState({ missingPaths: new Set(fw.missingPaths).add(path) });
        }
        if (path === current) setFailure({ path, reason: error instanceof Error ? error.message : String(error) });
      });
    }
    return () => { cancelled = true; };
  }, [elf, mode, address, index, counts, files, mapped, pending, rows, start, end, rules, resolve, parsing, revision, browserSourceRev, access, tr]);
  useEffect(() => {
    if (!missing || access !== 'native') return;
    const timer = window.setTimeout(retry, 4000);
    return () => window.clearTimeout(timer);
  }, [missing, access, revision]);
  const original = index.get(address);
  const locate = async () => {
    if (!original) return;
    if (access === 'native') {
      const dir = await pickSourceDirectory();
      const fw = useFirmwareStore.getState();
      if (!dir || fw.elf !== elf) return;
      const prefix = original.replace(/\\/g, '/').replace(/[^/]+$/, '') || './';
      const rule = { id: 'source-' + Date.now(), fromPrefix: prefix, toPrefix: dir };
      fw.setPathRules(prev => [rule, ...prev.filter(r => r.fromPrefix !== prefix)]);
      return;
    }
    const mounted = supportsDirectoryPicker()
      ? Boolean(await pickBrowserDirectoryRoot(original))
      : await pickFallbackBrowserFolder(original);
    if (!mounted) return;
    useFirmwareStore.setState({ missingPaths: new Set() });
    retry();
  };
  return { missing, reason: failure?.reason, original, retry, locate: original && access !== 'missing-index' ? locate : undefined };
}
