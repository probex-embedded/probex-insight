// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from './useTargetEdit';
import { Activity, ChevronDown, ChevronRight, CornerDownRight, History, PanelBottomOpen, Pencil, Trash2 } from 'lucide-react';
import React, { useMemo, useState } from 'react';
import {
  bitsOf,
  displayValue,
  parseWatchInput,
  ramRange,
  valueChanged,
  visibleMembers,
  type DisplayFormat,
} from '../engine/inspection';
import { scalarType } from '../engine/watchTypes';
import { useWorkspaceText } from '../i18n';
import { useFirmwareStore, useSessionStore } from '../stores';
import { getThemeChannelColor, ThemeDefinition } from '../theme/themes';
import type { WatchChildField } from '../types/debugger';
import { CpuArchitecture, UiDensity, WatchValueType, WatchVariable } from '../types/debugger';
import { Checkbox, InlineEdit, MiniSelect, TextButton } from '../ui';
import { ArrayPreview, FieldValue } from './WatchDetails';
import { ScopeChannelLabel } from './ScopeChannelLabel';

export interface WatchTableProps {
  activeTheme: ThemeDefinition;
  density: UiDensity;
  architecture: CpuArchitecture;
  cycle?: number;
  inspectRam?: (address: number, length: number) => Promise<Uint8Array | undefined>;
  watchVariables: WatchVariable[];
  isHalted: boolean;
  stopped?: Set<string>;
  onToggleHaltOnly?: (id: string) => void;
  onOpenWaveform?: (id: string) => void;
  onDockWaveform?: (id: string) => void;
  onToggleWatchPlot: (id: string) => void;
  onChangeWatchType: (id: string, type: WatchValueType, layout?: string) => void;
  liveEdits?: ReadonlySet<string>;
  onBeginLiveEdit?: (watch: WatchVariable) => ((value: number) => Promise<void>) | undefined;
  onEditWatchValue: (id: string, val: number) => void;
  onRemoveWatch: (id: string) => void;
  onJumpToMemory: (addr: number) => void;
  onEditWatchField: (id: string, field: WatchChildField, text: string) => void;
}

interface Props extends WatchTableProps {
  format: DisplayFormat;
  pointer: (address?: number) => React.ReactNode;
  addressLink: (address: number) => React.ReactNode;
  pinWatch: (
    name: string,
    address: number,
    type: WatchValueType | undefined,
    initial: number
  ) => React.ReactNode;
  expandedWatchIds: Set<string>;
  toggleWatchExpand: (id: string) => void;
}

export function WatchTable({
  architecture,
  activeTheme,
  density,
  cycle,
  watchVariables,
  isHalted,
  inspectRam,
  stopped,
  onJumpToMemory,
  onToggleHaltOnly,
  onOpenWaveform,
  onDockWaveform,
  onToggleWatchPlot,
  onChangeWatchType,
  onEditWatchValue,
  liveEdits,
  onBeginLiveEdit,
  onRemoveWatch,
  onEditWatchField,
  format,
  pointer,
  addressLink,
  pinWatch,
  expandedWatchIds,
  toggleWatchExpand,
}: Props) {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const showAccess = architecture === 'RISCV_RV32' && !!onToggleHaltOnly;
  const [openArrays, setOpenArrays] = useState<{ ids: Set<string>; cycle?: number }>();
  const toggleArray = (id: string) =>
    setOpenArrays((previous) => {
      const ids = new Set(previous?.cycle === cycle ? previous?.ids : []);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ids, cycle };
    });
  const types = useFirmwareStore((s) => s.elf.dwarfTypes);
  const variables = useFirmwareStore((s) => s.elf.dwarfVariables);
  const arrays = useMemo(() => {
    const result = new Map<string, NonNullable<import('../types/debugger').DwarfVariableDef['array']>>();
    for (const v of variables ?? [])
      if (v.array && v.address !== undefined) result.set(v.name + ':' + v.address, v.array);
    return result;
  }, [variables]);
  const layouts = useMemo(
    () =>
      Object.keys(types ?? {})
        .filter((name) => types![name]!.fields?.length)
        .sort()
        .map((name) => (
          <option key={name} value={'struct:' + name}>
            {name}
          </option>
        )),
    [types]
  );
  const chip = useSessionStore((s) => s.selectedChipId);
  const [editing, setEditing] = useTargetEdit<{
    watch: WatchVariable;
    live?: (value: number) => Promise<void>;
  } | null>(null);
  const [watchDraft, setWatchDraft] = useState('');
  React.useEffect(() => setEditing(null), [isHalted, isHalted ? cycle : undefined, chip]);
  React.useEffect(() => {
    if (editing?.live && !liveEdits?.has(editing.watch.id)) setEditing(null);
  }, [editing, liveEdits]);
  return (
    <table
      data-watch-table={isCompact ? 'compact' : 'normal'}
      className={`w-full ${isCompact ? 'text-[11px]' : 'text-xs'} font-mono`}
    >
      <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0">
        <tr>
          <th className={`${isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'} text-left font-medium w-14`}>
            {tr('图')}
          </th>
          <th className={`${isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'} text-left font-medium`}>
            {tr('变量名')}
          </th>
          <th className={`${isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'} text-right font-medium`}>
            {tr('实时值')}
          </th>
          <th className={`${isCompact ? 'py-0.5 px-1' : 'py-1 px-1.5'} text-left font-medium w-[86px]`}>
            {tr('类型')}
          </th>
          {showAccess && <th className="w-16 font-medium">{tr('读取')}</th>}
          <th className="w-[30px]" />
        </tr>
      </thead>
      <tbody className="divide-y divide-oz-divider">
        {watchVariables.map((w, idx) => {
          const changed =
            w.bits !== undefined && w.prevBits !== undefined
              ? w.bits !== w.prevBits || w.bitsHigh !== w.prevBitsHigh
              : valueChanged(w.value, w.prevValue);
          const haltOnly = stopped?.has(w.id);
          const history = w.history?.map((h) =>
            displayValue(h.value, w.type, format, undefined, h.bits, h.bitsHigh)
          );
          const live = !isHalted && !!onBeginLiveEdit && liveEdits?.has(w.id);
          const editable = isHalted || live;
          const isEditing = editing?.watch.id === w.id && editing.watch.address === w.address &&
            editing.watch.type === w.type && (editing.live ? live : isHalted);
          const channelColor = getThemeChannelColor(activeTheme, idx);
          const array = arrays.get(w.name + ':' + w.address);
          const arrayOpen = !!openArrays?.ids.has(w.id) && openArrays.cycle === cycle;
          const hasChildren = !!w.children?.length;
          const layout = w.typeName && types?.[w.typeName]?.fields?.length ? w.typeName : undefined;
          const isExpanded = hasChildren && expandedWatchIds.has(w.id);
          return (
            <React.Fragment key={w.id}>
              <tr data-watch-name={w.name} className="hover:bg-oz-surface">
                <td className={isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'}>
                  {!haltOnly && !array && !layout && (
                    <div className="flex items-center justify-center gap-1">
                      <Checkbox
                        checked={w.plotEnabled}
                        onChange={() => onToggleWatchPlot(w.id)}
                        style={{ accentColor: channelColor }}
                        className="cursor-pointer"
                        title={tr('开启/关闭实时波形绘图')}
                      />
                      {onOpenWaveform && (
                        <TextButton
                          type="button"
                          data-watch-wave={w.name}
                          title={tr('打开波形，运行时开始采集勾选的通道')}
                          aria-label={w.name + ' ' + tr('查看波形')}
                          className="block text-oz-accent-text hover:text-oz-text cursor-pointer"
                          onClick={() => onOpenWaveform(w.id)}
                        >
                          <Activity className="size-3.5" />
                        </TextButton>
                      )}
                      {onDockWaveform && (
                        <TextButton
                          type="button"
                          data-watch-dock={w.name}
                          title={tr('在当前布局中通过 Dockview 弹出独立信号面板')}
                          aria-label={w.name + ' Dock'}
                          className="block text-oz-muted hover:text-oz-accent-text cursor-pointer"
                          onClick={() => onDockWaveform(w.id)}
                        >
                          <PanelBottomOpen className="size-3.5" />
                        </TextButton>
                      )}
                    </div>
                  )}
                </td>
                <td
                  className={`${isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'} truncate max-w-[155px]`}
                  title={`${w.name}${w.typeName ? ` (${w.typeName})` : ''} @ 0x${(w.address >>> 0).toString(16).padStart(8, '0')}`}
                >
                  <div className="flex items-center gap-1 min-w-0">
                    {hasChildren && (
                      <TextButton
                        type="button"
                        onClick={() => toggleWatchExpand(w.id)}
                        className="text-oz-accent-text hover:text-oz-text shrink-0 cursor-pointer"
                        title={isExpanded ? tr('折叠结构体成员') : tr('展开结构体成员')}
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-3 h-3" />
                        ) : (
                          <ChevronRight className="w-3 h-3" />
                        )}
                      </TextButton>
                    )}
                    {!haltOnly && !array && !layout && !hasChildren ? (
                      <ScopeChannelLabel watch={w} showSymbol />
                    ) : (
                      <span
                        onClick={hasChildren ? () => toggleWatchExpand(w.id) : undefined}
                        className={`text-oz-text truncate ${hasChildren ? 'cursor-pointer font-medium' : ''}`}
                      >
                        {w.name}
                      </span>
                    )}
                    {w.typeName && (
                      <span className="text-[10px] text-oz-accent-text truncate @max-[500px]/vars:hidden">
                        {w.typeName}
                      </span>
                    )}
                    {addressLink(w.address)}
                    {!array &&
                      !layout &&
                      !hasChildren &&
                      (w.type === 'u32' || w.type === 'hex32') &&
                      pointer(w.bits ?? bitsOf(w.value, w.type))}
                  </div>
                </td>
                <td className={`${isCompact ? 'py-0.5 px-1.5' : 'py-1 px-2'} text-right tabular-nums`}>
                  <div className="flex items-center justify-end gap-1 min-w-0">
                    {hasChildren ? (
                      <TextButton
                        type="button"
                        onClick={() => toggleWatchExpand(w.id)}
                        className="text-[10px] text-oz-muted hover:text-oz-accent-text cursor-pointer"
                      >
                        {w.children!.length} {tr('个成员')}
                        {layout && types![layout]!.byteSize > 64 ? ' ' + tr('· 前64B') : ''}
                      </TextButton>
                    ) : array ? (
                      inspectRam ? (
                        <TextButton
                          data-array-toggle={w.name}
                          aria-expanded={arrayOpen}
                          className="inline-flex items-center text-oz-accent-text text-[10px]"
                          onClick={() => toggleArray(w.id)}
                        >
                          {arrayOpen ? (
                            <ChevronDown className="size-3" />
                          ) : (
                            <ChevronRight className="size-3" />
                          )}
                          {arrayOpen ? tr('收起') : tr('展开数组')} [{array.count}]
                        </TextButton>
                      ) : (
                        <span className="text-oz-muted">
                          {array.count} {tr('项')}
                        </span>
                      )
                    ) : layout ? (
                      <span
                        className="text-oz-faint"
                        title={tr('下次停机采集可用的结构体字段，最多 64 字节')}
                      >
                        —
                      </span>
                    ) : isEditing ? (
                      <InlineEdit
                        autoFocus
                        type="text"
                        value={watchDraft}
                        onFocus={e => e.currentTarget.select()}
                        aria-label={w.name + ' · ' + (live ? tr('运行中修改，Enter 直接写入 RAM') : tr('Enter 写入'))}
                        onChange={(e) => setWatchDraft(e.target.value)}
                        title={live ? tr('运行中修改，Enter 直接写入 RAM') : tr('Enter 写入') + ' ' + w.type + tr('，Esc 取消')}
                        aria-invalid={parseWatchInput(watchDraft, w.type) === undefined}
                        onBlur={() => setEditing(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && editable && !e.repeat && !e.nativeEvent.isComposing) {
                            const v = parseWatchInput(watchDraft, w.type);
                            if (v === undefined) return;
                            if (editing.live) void editing.live(v);
                            else onEditWatchValue(w.id, v);
                            setEditing(null);
                          }
                          if (e.key === 'Escape') setEditing(null);
                        }}
                      />
                    ) : (
                      <TextButton
                        type="button"
                        disabled={!editable || (w.bits === undefined && !Number.isFinite(w.value))}
                        data-watch-value={w.address}
                        data-live-edit={live || undefined}
                        data-changed={changed}
                        title={
                          displayValue(w.value, w.type, format, undefined, w.bits, w.bitsHigh) +
                          ' · ' +
                          (changed
                            ? tr('上次') +
                              ' ' +
                              displayValue(
                                w.prevValue,
                                w.type,
                                format,
                                undefined,
                                w.prevBits,
                                w.prevBitsHigh
                              ) +
                              ' · '
                            : '') +
                          (live ? tr('运行中修改，Enter 直接写入 RAM') : isHalted
                            ? tr('按') + ' ' + w.type + ' ' + tr('修改 RAM 变量值')
                            : tr('暂停目标后可直接修改变量'))
                        }
                        onClick={() => {
                          const commit = live ? onBeginLiveEdit?.(w) : undefined;
                          if (!isHalted && !commit) return;
                          setEditing({ watch: w, live: commit });
                          setWatchDraft(displayValue(w.value, w.type, 'auto', undefined, w.bits, w.bitsHigh));
                        }}
                        className={`min-w-0 truncate ${
                          changed ? 'bg-oz-warning-soft text-oz-warning-text font-semibold' : 'text-oz-text'
                        } ${editable ? 'hover:text-oz-accent-text cursor-pointer' : 'cursor-default'}`}
                      >
                        {live && <Pencil className="inline size-3 text-oz-accent-text mr-1" aria-hidden />}
                        {displayValue(w.value, w.type, format, undefined, w.bits, w.bitsHigh)}
                        {w.unit ? <span className="text-oz-faint ml-1">{w.unit}</span> : null}
                      </TextButton>
                    )}
                    {!!history?.length && !array && !layout && !isEditing && (
                      <div
                        data-watch-history={w.name}
                        title={tr('历史值（从新到旧）') + '\n' + history.join('\n')}
                        className="shrink-0 text-oz-muted cursor-help"
                      >
                        <History className="size-3" />
                        <span className="sr-only">
                          {tr('上次')} {history[0]}
                        </span>
                      </div>
                    )}
                  </div>
                </td>
                <td className="py-1 px-1">
                  <MiniSelect
                    aria-label={tr('格式')}
                    data-watch-type={w.address}
                    title={tr('改变采集类型，结构体字段在下一次停机时更新（最多 64 字节）')}
                    value={layout ? 'struct:' + layout : w.type}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value.startsWith('struct:')) onChangeWatchType(w.id, 'hex32', value.slice(7));
                      else onChangeWatchType(w.id, value as WatchValueType);
                    }}
                    className="w-full"
                  >
                    <option value="u8">u8</option>
                    <option value="i8">i8</option>
                    <option value="u16">u16</option>
                    <option value="i16">i16</option>
                    <option value="f32">float</option>
                    <option value="f64">double</option>
                    <option value="u32">u32</option>
                    <option value="i32">i32</option>
                    <option value="hex32">hex</option>
                    {layouts.length > 0 && <optgroup label="DWARF">{layouts}</optgroup>}
                  </MiniSelect>
                </td>
                {showAccess && (
                  <td className="text-center">
                    <TextButton
                      type="button"
                      data-watch-access={w.name}
                      aria-pressed={!!haltOnly}
                      disabled={haltOnly && !w.haltOnly}
                      className="bg-oz-surface px-1 text-[10px] text-oz-muted enabled:hover:text-oz-accent-text enabled:cursor-pointer whitespace-nowrap"
                      title={
                        haltOnly
                          ? tr('停机时通过 Program Buffer 读取，运行时保留停机值。') +
                            (w.haltOnly ? tr('点击恢复自动选择') : tr('缓存属性未知或与停机项重叠'))
                          : tr('运行时通过 SBA 读取本地内存。点击改为仅停机时通过 Program Buffer 刷新')
                      }
                      onClick={() => onToggleHaltOnly(w.id)}
                    >
                      {haltOnly ? tr('停机刷新') : 'SBA'}
                    </TextButton>
                  </td>
                )}
                <td className="py-1 px-1">
                  <TextButton
                    type="button"
                    aria-label={tr('移除观察') + ' ' + w.name}
                    onClick={() => onRemoveWatch(w.id)}
                    className="size-6 inline-flex items-center justify-center text-oz-faint hover:text-oz-danger-text hover:bg-oz-elevated cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </TextButton>
                </td>
              </tr>
              {arrayOpen && array && !layout && inspectRam && (
                <tr>
                  <td colSpan={showAccess ? 6 : 5}>
                    <ArrayPreview
                      key={cycle + ':' + w.address}
                      chip={chip}
                      address={w.address}
                      array={array}
                      pin={(index, addr, value) =>
                        pinWatch(
                          w.name + '[' + index + ']',
                          addr,
                          scalarType(array.kind, array.stride),
                          value
                        )
                      }
                      read={inspectRam}
                      jump={onJumpToMemory}
                      format={format}
                    />
                  </td>
                </tr>
              )}
              {isExpanded &&
                visibleMembers(w.children!, (path) => expandedWatchIds.has(w.id + ':' + path)).map(
                  ({ path, label, depth, changed, field }) =>
                    field ? (
                      <tr
                        key={`${w.id}.${field.name}.${field.offset}`}
                        className="bg-oz-canvas/55 hover:bg-oz-surface text-[10px]"
                      >
                        <td className="py-0.5 px-1.5 text-right text-oz-faint">
                          <CornerDownRight className="size-3 inline" />
                        </td>
                        <td
                          className="py-0.5 px-1.5"
                          style={{ paddingLeft: 6 + depth * 10 }}
                          title={`${w.name}.${field.name} (+0x${field.offset.toString(16)}) @ 0x${(field.address >>> 0).toString(16).padStart(8, '0')}`}
                        >
                          <TextButton
                            type="button"
                            onClick={() => onJumpToMemory(field.address)}
                            className="text-left inline-flex items-center gap-1 text-oz-secondary hover:text-oz-accent-text cursor-pointer"
                          >
                            <span className="truncate">.{label}</span>
                            <span className="text-oz-faint @max-[480px]/vars:hidden">
                              +0x{field.offset.toString(16)}
                            </span>
                          </TextButton>
                        </td>
                        <td className="py-0.5 px-1.5 text-right tabular-nums text-oz-text">
                          <FieldValue
                            key={cycle + ':' + field.address}
                            field={field}
                            format={format}
                            edit={
                              isHalted && ramRange(chip, field.address, field.byteSize ?? 0)
                                ? (text) => onEditWatchField(w.id, field, text)
                                : undefined
                            }
                          />
                          {field.kind === 'pointer' && pointer(field.bits)}
                        </td>
                        <td title={field.typeName} className="py-0.5 px-1 text-oz-faint truncate">
                          {field.typeName}
                        </td>
                        <td colSpan={showAccess ? 2 : 1}>
                          {pinWatch(
                            w.name + '.' + path,
                            field.address,
                            scalarType(field.kind, field.byteSize),
                            field.rawValue
                          )}
                        </td>
                      </tr>
                    ) : (
                      <tr key={w.id + ':' + path} className="bg-oz-canvas/55">
                        <td />
                        <td colSpan={showAccess ? 5 : 4} style={{ paddingLeft: 6 + depth * 10 }}>
                          <TextButton
                            type="button"
                            data-watch-group={path}
                            aria-expanded={expandedWatchIds.has(w.id + ':' + path)}
                            className={changed ? 'text-oz-warning-text' : 'text-oz-accent-text'}
                            title={w.name + '.' + path}
                            onClick={() => toggleWatchExpand(w.id + ':' + path)}
                          >
                            {expandedWatchIds.has(w.id + ':' + path) ? (
                              <ChevronDown className="size-3 inline" />
                            ) : (
                              <ChevronRight className="size-3 inline" />
                            )}{' '}
                            {label}
                            {changed && ' •'}
                          </TextButton>
                        </td>
                      </tr>
                    )
                )}
            </React.Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
