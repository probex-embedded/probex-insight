// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useRef, useState } from 'react';
import { FileUp, RefreshCw, Search, Trash2 } from 'lucide-react';
import {
  deleteCortexPack,
  importCortexPack,
  listCortexPacks,
  pickCortexImageFile,
  pickCortexSupportDirectory,
  searchAllCortexCatalog,
  searchCortexCatalog,
  type CortexCatalogDevice,
  type CortexPackRecord,
} from '../engine/cortexEngine';
import {
  buildImportedCores,
  manualImportedCores,
  pruneImportedCortexTargets,
  registerImportedCortexTarget,
  type CortexSecurityState,
} from '../engine/cortexPackRegistry';
import { Badge, Button, Input } from '../ui';
import { useI18n } from '../i18n';

export function CortexPackPicker({ onSelect }: { onSelect: (targetId: string) => void }) {
  const { locale } = useI18n();
  const en = locale === 'en-US';
  const [packs, setPacks] = useState<CortexPackRecord[]>([]);
  const [packId, setPackId] = useState('');
  const [query, setQuery] = useState('');
  const [devices, setDevices] = useState<CortexCatalogDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [security, setSecurity] = useState<'' | CortexSecurityState>('');
  const [supportPath, setSupportPath] = useState('');
  const [imagePath, setImagePath] = useState('');
  const [targetSel, setTargetSel] = useState('');
  const [apOverride, setApOverride] = useState('');
  const requestSequence = useRef(0);
  const choosing = useRef(false);

  const refresh = async (preferred?: string) => {
    setError(null);
    try {
      const next = await listCortexPacks();
      setPacks(next);
      pruneImportedCortexTargets(next.map((pack) => pack.id));
      setPackId((current) => {
        if (preferred && next.some((pack) => pack.id === preferred)) return preferred;
        if (current === '*') return '*';
        return next.some((pack) => pack.id === current) ? current : (next[0]?.id ?? '');
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!packId) {
      setDevices([]);
      return;
    }
    const sequence = ++requestSequence.current;
    setBusy(true);
    setError(null);
    void (packId === '*' ? searchAllCortexCatalog(query, 500) : searchCortexCatalog(query, 500, packId))
      .then((next) => {
        if (requestSequence.current === sequence) setDevices(next);
      })
      .catch((cause) => {
        if (requestSequence.current === sequence) {
          setDevices([]);
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (requestSequence.current === sequence) setBusy(false);
      });
  }, [packId, query]);

  const choose = async (device: CortexCatalogDevice) => {
    const targetPackId = device.packId ?? (packId === '*' ? '' : packId);
    if (!targetPackId) return;
    if (device.coreProfile.trustZone === 'optional' && !security) {
      setError(en
        ? 'This core supports optional TrustZone. Choose disabled, secure or non-secure first.'
        : '该核心支持可选 TrustZone，请先选择已禁用、安全态或非安全态。');
      return;
    }
    const targetSelText = targetSel.trim();
    const parsedTargetSel = targetSelText ? Number.parseInt(targetSelText.replace(/^0x/i, ''), 16) : undefined;
    const validTargetSel = parsedTargetSel === undefined || (
      /^(?:0x)?[0-9a-f]+$/i.test(targetSelText) &&
      Number.isSafeInteger(parsedTargetSel) && parsedTargetSel >= 0 && parsedTargetSel < 0xffff_ffff &&
      (parsedTargetSel & 1) === 1
    );
    if (!validTargetSel) {
      setError(en ? 'TARGETSEL must be a 32-bit value with bit 0 set, excluding 0xFFFFFFFF.' : 'TARGETSEL 必须是 bit 0 为 1 的 32 位值，不能为 0xFFFFFFFF。');
      return;
    }
    const state = device.coreProfile.trustZone === 'optional'
      ? security || undefined
      : 'disabled';
    let manualAps: number[] = [];
    if (apOverride.trim()) {
      const parts = apOverride.trim().split(/[,\s]+/).filter(Boolean);
      const invalid = !parts.length || parts.some((part) => !/^(?:0x[0-9a-f]+|\d+)$/i.test(part));
      manualAps = invalid ? [] : parts.map((part) => Number(part));
      if (invalid || manualAps.some((ap) => !Number.isInteger(ap) || ap < 0 || ap > 255)
          || new Set(manualAps).size !== manualAps.length) {
        setError(en
          ? 'AP override must be a comma-separated list of unique APs 0–255 (hex or decimal).'
          : 'AP 列表必须是 0–255 的唯一整数（支持十六进制/十进制，逗号分隔）。');
        return;
      }
    }
    if (choosing.current) return;
    choosing.current = true;
    try {
      let cores;
      if (manualAps.length) {
        cores = manualImportedCores(device, manualAps);
      } else {
        try {
          const siblings = await searchCortexCatalog(device.name, 500, targetPackId);
          cores = buildImportedCores(device, siblings);
        } catch {
          cores = buildImportedCores(device, []);
        }
      }
      const target = registerImportedCortexTarget(targetPackId, device, state, {
        supportPath: supportPath || undefined,
        imagePath: imagePath || undefined,
        swdTargetSel: parsedTargetSel,
      }, cores);
      onSelect(target.id);
    } finally {
      choosing.current = false;
    }
  };

  const removePack = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await deleteCortexPack(id);
      pruneImportedCortexTargets(packs.filter((pack) => pack.id !== id).map((pack) => pack.id));
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const importPack = async () => {
    setError(null);
    setBusy(true);
    try {
      const record = await importCortexPack();
      if (record) await refresh(record.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={busy} onClick={() => void importPack()}>
          <FileUp className="w-3.5 h-3.5" />
          {en ? 'Import CMSIS DFP pack…' : '导入 CMSIS DFP 包…'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void refresh(packId)}>
          <RefreshCw className="w-3.5 h-3.5" />
          {en ? 'Refresh' : '刷新'}
        </Button>
        <select
          aria-label={en ? 'TrustZone configuration' : 'TrustZone 配置'}
          className="h-8 rounded border border-oz-border bg-oz-panel px-2 text-xs text-oz-text"
          value={security}
          onChange={(event) => setSecurity(event.target.value as '' | CortexSecurityState)}
        >
          <option value="">{en ? 'TrustZone: not specified' : 'TrustZone：未指定'}</option>
          <option value="disabled">{en ? 'Disabled' : '已禁用'}</option>
          <option value="secure">{en ? 'Secure state' : '安全态'}</option>
          <option value="non-secure">{en ? 'Non-secure state' : '非安全态'}</option>
        </select>
        <Button variant="ghost" disabled={busy} onClick={() => void (async () => {
          const value = await pickCortexSupportDirectory().catch(() => null);
          if (value) setSupportPath(value);
        })()}>
          {en ? 'Support files…' : '支持文件目录…'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void (async () => {
          const value = await pickCortexImageFile().catch(() => null);
          if (value) setImagePath(value);
        })()}>
          {en ? 'Image file…' : '脚本镜像文件…'}
        </Button>
        <Input
          className="h-8 w-32 font-mono"
          placeholder="TARGETSEL"
          value={targetSel}
          onChange={(event) => setTargetSel(event.target.value)}
        />
        <Input
          className="h-8 w-24 font-mono"
          title={en ? 'Optional comma-separated AP list (0,1,2)' : '可选 AP 列表（0,1,2）'}
          placeholder="APs 0,1"
          value={apOverride}
          onChange={(event) => setApOverride(event.target.value)}
        />
        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 text-oz-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <Input
            className="w-full pl-8 h-8"
            placeholder={en ? 'Search devices in the selected pack…' : '搜索所选包内的芯片…'}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            disabled={!packId}
          />
        </div>
      </div>

      {(supportPath || imagePath) && (
        <div className="text-[10px] text-oz-muted break-all">
          {supportPath && <div>$S: {supportPath}</div>}
          {imagePath && <div>image: {imagePath}</div>}
        </div>
      )}
      <div className="grid grid-cols-[210px_1fr] border border-oz-border rounded bg-oz-canvas overflow-hidden h-[230px]">
        <div className="border-r border-oz-border flex flex-col min-h-0">
          <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
            {en ? 'Installed packs' : '已安装的包'}
          </div>
          <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
            {packs.length > 0 && (
              <button
                type="button"
                onClick={() => setPackId('*')}
                className={`w-full rounded px-2 py-1.5 text-left transition-colors ${
                  packId === '*' ? 'bg-oz-accent-soft text-oz-accent-text' : 'text-oz-text hover:bg-oz-hover'
                }`}
              >
                <div className="truncate text-xs font-medium">{en ? 'All installed packs' : '全部已安装包'}</div>
                <div className="truncate text-[10px] text-oz-muted">
                  {en ? 'Search across packs' : '跨包搜索'}
                </div>
              </button>
            )}
            {packs.map((pack) => {
              const active = pack.id === packId;
              return (
                <div
                  key={pack.id}
                  className={`flex items-center gap-1 rounded transition-colors ${
                    active ? 'bg-oz-accent-soft text-oz-accent-text' : 'text-oz-text hover:bg-oz-hover'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setPackId(pack.id)}
                    className="min-w-0 flex-1 rounded px-2 py-1.5 text-left"
                  >
                    <div className="truncate text-xs font-medium" title={pack.fileName}>{pack.fileName}</div>
                    <div className="truncate text-[10px] text-oz-muted">
                      {pack.version ? `v${pack.version} · ` : ''}{pack.deviceCount} {en ? 'devices' : '个器件'} · {pack.id.slice(0, 10)}
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={en ? 'Delete pack' : '删除 DFP 包'}
                    title={en ? 'Delete pack' : '删除 DFP 包'}
                    disabled={busy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void removePack(pack.id);
                    }}
                    className="mr-1 rounded p-1 text-oz-muted hover:text-oz-danger-text disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
            {!packs.length && (
              <div className="px-2 py-6 text-center text-xs text-oz-muted">
                {en ? 'No DFP pack imported yet' : '尚未导入 DFP 包'}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-col min-h-0">
          <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
            {en ? 'Devices in pack' : '包内器件'}
          </div>
          <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
            {devices.map((device) => (
              <button
                key={`${device.packId ?? packId}:${device.vendor}:${device.name}:${device.core}:${device.processor ?? ''}:${device.ap}`}
                type="button"
                disabled={busy}
                onClick={() => void choose(device)}
                className="w-full rounded px-2.5 py-1.5 text-left transition-colors text-oz-text hover:bg-oz-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-xs">{device.name}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {device.coreProfile.trustZone === 'optional' && <Badge tone="neutral">TZ?</Badge>}
                    {device.coreProfile.trustZone === 'unknown' && <Badge tone="neutral">TZ?</Badge>}
                    {device.coreProfile.cpuidPart === null && <Badge tone="neutral">ID?</Badge>}
                    {device.hasScript && <Badge tone="neutral">script</Badge>}
                    {device.hasDfpFlash && <Badge tone="neutral">DFP</Badge>}
                    {device.banks.length > 0 && <Badge tone="neutral">FLM</Badge>}
                    <Badge tone={device.supportLevel === 'verified' ? 'success' : 'neutral'}>
                      {device.supportLevel === 'verified'
                        ? en ? 'Verified' : '已验证'
                        : device.supportLevel === 'model'
                          ? en ? 'Model' : '模型验证'
                          : en ? 'Catalog' : '仅目录'}
                    </Badge>
                  </div>
                </div>
                <div className="truncate text-[10px] text-oz-muted">
                  {device.vendor} · {device.core} · {device.coreProfile.architecture}
                  {device.processor ? ` · ${device.processor}` : ''}
                  {packId === '*' && device.packId ? ` · pack ${device.packId.slice(0, 8)}` : ''}
                </div>
              </button>
            ))}
            {!devices.length && !busy && packId && (
              <div className="px-2 py-6 text-center text-xs text-oz-muted">
                {en ? 'No matching devices' : '没有匹配的器件'}
              </div>
            )}
            {busy && (
              <div className="px-2 py-6 text-center text-xs text-oz-muted">
                {en ? 'Loading…' : '正在读取…'}
              </div>
            )}
          </div>
        </div>
      </div>
      {error && <div className="text-xs text-oz-danger break-words">{error}</div>}
    </div>
  );
}
