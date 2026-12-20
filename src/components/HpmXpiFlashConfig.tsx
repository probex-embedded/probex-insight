// SPDX-License-Identifier: BSD-3-Clause
import { useState } from 'react';
import { Code2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import type { XpiBankConfig } from '../engine/targetProfile';
import {
  decodeXpiOptions,
  encodeXpiOptions,
  formatXpiSummary,
  isXpiOption1Active,
  XPI_NOR_OPTION_TAG,
  xpiConnectionLabel,
  xpiFreqLabel,
  xpiIoVoltageLabel,
  xpiMiscLabel,
  xpiPadsLabel,
  xpiPinGroupLabel,
  xpiProbeLabel,
  xpiQuadEnableLabel,
  type DecodedXpiOptions,
} from '../engine/hpmXpiOptions';
import { Badge, Button, Input, SegmentedControl, Select } from '../ui';
import { useI18n, useWorkspaceText } from '../i18n';

export interface XpiFlashDraft {
  header: 0xfcf90001 | 0xfcf90002;
  opt0: string;
  opt1: string;
}

const hex32 = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
const hexShort = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase();

export function parseHexU32(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed || !/^(?:0x)?[0-9a-f]+$/i.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed.replace(/^0x/i, ''), 16);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed : null;
}

function range(start: number, endInclusive: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= endInclusive; i++) out.push(i);
  return out;
}

function withCurrentOption(values: number[], current: number): number[] {
  return values.includes(current) ? values : [...values, current];
}

export function HpmXpiFlashConfig({
  bank,
  controllers,
  enabled,
  draft,
  isCustom,
  error,
  onChange,
  onReset,
}: {
  bank: XpiBankConfig;
  controllers?: React.ReactNode;
  enabled: boolean;
  draft: XpiFlashDraft;
  isCustom: boolean;
  error: string | null;
  onChange: (next: XpiFlashDraft) => void;
  onReset: () => void;
}) {
  const tr = useWorkspaceText();
  const { locale } = useI18n();
  const en = locale === 'en-US';
  const [showRawHex, setShowRawHex] = useState(false);

  const opt0Num = parseHexU32(draft.opt0) ?? bank.opt0;
  const opt1Num = draft.header === 0xfcf90002 ? (parseHexU32(draft.opt1) ?? bank.opt1) : 0;
  const decoded = decodeXpiOptions(draft.header, opt0Num, opt1Num);
  const opt1Active = isXpiOption1Active(decoded);

  const patchDecoded = (patch: Partial<DecodedXpiOptions>) => {
    const next: DecodedXpiOptions = {
      ...decoded,
      tag: XPI_NOR_OPTION_TAG,
      headerReserved: 0,
      ...patch,
    };
    const encoded = encodeXpiOptions(next);
    const header: 0xfcf90001 | 0xfcf90002 = next.words >= 2 ? 0xfcf90002 : 0xfcf90001;
    onChange({
      header,
      opt0: hexShort(encoded.opt0),
      opt1: header === 0xfcf90002 ? hexShort(encoded.opt1) : '0x0',
    });
  };

  const summary = formatXpiSummary(draft.header, opt0Num, opt1Num, en);

  return (
    <div
      data-hpm-xpi-params
      className="bg-oz-panel border border-oz-border rounded-md overflow-hidden"
    >
      {/* Panel header */}
      <div className="px-3 py-2 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <SlidersHorizontal className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
          <span className="font-semibold text-oz-text">4 · {tr('XPI Flash 参数')}</span>
          {!controllers && <Badge tone={isCustom ? 'accent' : 'neutral'}>
            {isCustom ? tr('自定义参数') : tr('默认参数')}
          </Badge>}
          <span className="font-mono text-[11px] text-oz-muted">
            {bank.name === 'xpi0_hybrid' ? 'XPI0' : bank.name.toUpperCase()} @ {hex32(bank.controllerBase)}
            {!controllers && ` · Flash ${hex32(bank.flashBase)}`}
          </span>
          {controllers && <span className="text-[11px] text-oz-muted">{enabled ? (en ? 'Probe when used' : '按需探测') : (en ? 'Disabled' : '未启用')}</span>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            size="xs"
            variant={showRawHex ? 'secondary' : 'ghost'}
            onClick={() => setShowRawHex((v) => !v)}
            data-xpi-raw-toggle
          >
            <Code2 className="w-3 h-3" />
            {tr('原始十六进制')}
          </Button>
          {isCustom && (
            <Button size="xs" variant="ghost" data-xpi-reset onClick={onReset}>
              <RotateCcw className="w-3 h-3" />
              {tr('恢复默认')}
            </Button>
          )}
        </div>
      </div>

      {controllers}
      {/* Decoded live summary bar */}
      <div className="px-3 py-1.5 border-b border-oz-divider flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="text-oz-text font-medium truncate" data-xpi-summary>
          {summary}
        </span>
        <span className="font-mono text-oz-muted shrink-0 tabular-nums">
          {hex32(draft.header)} · {hex32(opt0Num)} · {hex32(opt1Num)}
        </span>
      </div>

      <div className="p-3 space-y-3">
        {/* Top control: Option word count */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-oz-muted">{tr('配置字数')}</span>
            <SegmentedControl<'1' | '2'>
              value={opt1Active ? '2' : '1'}
              onChange={(w) => {
                const words = w === '2' ? 2 : 1;
                patchDecoded({ words });
              }}
              options={[
                { id: '1', label: tr('1 字（仅 Opt0）') },
                { id: '2', label: tr('2 字（Opt0 + Opt1）') },
              ]}
            />
          </div>
          <span className="text-[11px] text-oz-faint">
            {opt1Active
              ? tr('启用自定义通道、引脚组与 I/O 电平')
              : tr('仅配置协议与时钟，引脚使用芯片默认')}
          </span>
        </div>

        {/* Two structured sections: Protocol & Timing (Option 0) | Pinout & I/O (Option 1) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {/* Option 0 */}
          <div className="bg-oz-canvas border border-oz-border rounded p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-oz-secondary">
                {tr('协议与时序（Option 0）')}
              </span>
              <span className="font-mono text-[10px] text-oz-faint">{hex32(opt0Num)}</span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('XPI 时钟')}
                <Select
                  data-xpi-freq
                  value={decoded.freqOpt}
                  onChange={(e) => patchDecoded({ freqOpt: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 9), decoded.freqOpt).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiFreqLabel(opt, en)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('探测模式')}
                <Select
                  data-xpi-probe
                  value={decoded.probeType}
                  onChange={(e) => patchDecoded({ probeType: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 11), decoded.probeType).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiProbeLabel(opt)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('Quad 使能序列')}
                <Select
                  data-xpi-qe
                  value={decoded.quadEnableSeq}
                  onChange={(e) => patchDecoded({ quadEnableSeq: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 4), decoded.quadEnableSeq).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiQuadEnableLabel(opt, en)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('空周期（0=自动）')}
                <Input
                  data-xpi-dummy
                  type="number"
                  min={0}
                  max={255}
                  mono
                  value={decoded.dummyCycles}
                  onChange={(e) => {
                    const v = Math.max(0, Math.min(255, Number.parseInt(e.target.value, 10) || 0));
                    patchDecoded({ dummyCycles: v });
                  }}
                />
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('上电线宽')}
                <Select
                  data-xpi-por-pads
                  value={decoded.cmdPadsAfterPor}
                  onChange={(e) => patchDecoded({ cmdPadsAfterPor: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 3), decoded.cmdPadsAfterPor).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiPadsLabel(opt)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('初始化线宽')}
                <Select
                  data-xpi-init-pads
                  value={decoded.cmdPadsAfterInit}
                  onChange={(e) => patchDecoded({ cmdPadsAfterInit: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 3), decoded.cmdPadsAfterInit).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiPadsLabel(opt)}
                    </option>
                  ))}
                </Select>
              </label>
            </div>

            <label className="grid gap-1 text-[11px] text-oz-muted">
              {tr('附加模式')}
              <Select
                data-xpi-misc
                value={decoded.misc}
                onChange={(e) => patchDecoded({ misc: Number(e.target.value) })}
              >
                {withCurrentOption(range(0, 3), decoded.misc).map((opt) => (
                  <option key={opt} value={opt}>
                    {xpiMiscLabel(opt, en)}
                  </option>
                ))}
              </Select>
            </label>
          </div>

          {/* Option 1 */}
          <div
            className={`bg-oz-canvas border border-oz-border rounded p-2.5 space-y-2 transition-opacity ${
              opt1Active ? '' : 'opacity-60'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-oz-secondary">
                {tr('引脚与电气（Option 1）')}
              </span>
              <span className="font-mono text-[10px] text-oz-faint">
                {opt1Active ? hex32(opt1Num) : tr('使用默认')}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('连接通道')}
                <Select
                  data-xpi-conn
                  disabled={!opt1Active}
                  value={decoded.connectionSel}
                  onChange={(e) => patchDecoded({ connectionSel: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 4), decoded.connectionSel).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiConnectionLabel(opt)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('引脚组')}
                <Select
                  data-xpi-pin-group
                  disabled={!opt1Active}
                  value={decoded.pinGroupSel}
                  onChange={(e) => patchDecoded({ pinGroupSel: Number(e.target.value) })}
                >
                  {withCurrentOption(range(0, 1), decoded.pinGroupSel).map((opt) => (
                    <option key={opt} value={opt}>
                      {xpiPinGroupLabel(opt, en)}
                    </option>
                  ))}
                </Select>
              </label>

              <div className="grid gap-1 text-[11px] text-oz-muted">
                <span>{tr('I/O 电平')}</span>
                <SegmentedControl<'0' | '1'>
                  value={decoded.ioVoltage === 1 ? '1' : '0'}
                  onChange={(v) => {
                    if (!opt1Active) return;
                    patchDecoded({ ioVoltage: Number(v) });
                  }}
                  options={[
                    { id: '0', label: xpiIoVoltageLabel(0) },
                    { id: '1', label: xpiIoVoltageLabel(1) },
                  ]}
                />
              </div>

              <label className="grid gap-1 text-[11px] text-oz-muted">
                {tr('驱动强度（0=默认）')}
                <Input
                  data-xpi-drive
                  type="number"
                  min={0}
                  max={255}
                  mono
                  disabled={!opt1Active}
                  value={decoded.driveStrength}
                  onChange={(e) => {
                    const v = Math.max(0, Math.min(255, Number.parseInt(e.target.value, 10) || 0));
                    patchDecoded({ driveStrength: v });
                  }}
                />
              </label>
            </div>

            {!opt1Active && (
              <div className="pt-1 text-[11px] text-oz-faint">
                {tr('切换到「2 字（Opt0 + Opt1）」即可自定义通道、引脚组和 I/O 电平。')}
              </div>
            )}
          </div>
        </div>

        {/* Optional collapsible Raw Hex inputs for power users */}
        {showRawHex && (
          <div className="grid grid-cols-3 gap-2.5 pt-2 border-t border-oz-divider">
            <label className="grid gap-1 text-[11px] text-oz-muted">
              {tr('配置头')} (Header)
              <Select
                data-xpi-header
                value={draft.header}
                onChange={(e) => {
                  const nextHeader = Number(e.target.value) === 0xfcf90002 ? 0xfcf90002 : 0xfcf90001;
                  onChange({
                    ...draft,
                    header: nextHeader,
                    opt1: nextHeader === 0xfcf90002 ? draft.opt1 : '0x0',
                  });
                }}
              >
                <option value={0xfcf90001}>0xFCF90001 (1 Word)</option>
                <option value={0xfcf90002}>0xFCF90002 (2 Words)</option>
              </Select>
            </label>
            <label className="grid gap-1 text-[11px] text-oz-muted">
              Option 0
              <Input
                data-xpi-opt0
                mono
                value={draft.opt0}
                onChange={(e) => onChange({ ...draft, opt0: e.target.value })}
              />
            </label>
            <label className="grid gap-1 text-[11px] text-oz-muted">
              Option 1
              <Input
                data-xpi-opt1
                mono
                disabled={draft.header !== 0xfcf90002}
                value={draft.header === 0xfcf90002 ? draft.opt1 : '0x0'}
                onChange={(e) => onChange({ ...draft, opt1: e.target.value })}
              />
            </label>
          </div>
        )}

        {error && <div className="text-[11px] text-oz-danger-text">{error}</div>}
      </div>
    </div>
  );
}
