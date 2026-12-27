// SPDX-License-Identifier: BSD-3-Clause
import { scopePlan } from '../engine/scopePlan';
import { formatScopeRate, allScopePeriods, type ScopeRates } from '../engine/scopeRates';
import { type Locale, useI18nStore, workspaceNotice } from '../i18n';
import { dispatchPopoutRpc } from '../services/windowSync';
import { telemetryBus } from '../services/telemetryBus';
import type { ScopeChannelDisplay } from '../types/debugger';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

export function setChannelDisplay(id: string, display: ScopeChannelDisplay) {
  if (!display || useFirmwareStore.getState().offlineCrashDump || dispatchPopoutRpc({ op: 'setChannelDisplay', id, display })) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.setChannelDisplay(id, display));
}

export function currentScopePlan(session = useSessionStore.getState().probexSession,
  hart = useSessionStore.getState().activeCoreIndex) {
  const { selectedChipId } = useSessionStore.getState();
  const { snapshot, liveRunningWatch } = useDebugStore.getState();
  return scopePlan(snapshot.watchVariables, selectedChipId, useFirmwareStore.getState().elf,
    hart, session, liveRunningWatch);
}

export function scopeRateWarning({ periods, fixedPeriods, recommendedUs }: ScopeRates, period: number, locale: Locale) {
  const message = (text: string, us: number) =>
    workspaceNotice(locale, text).replace('{rate}', formatScopeRate(1e6 / us));
  if (periods.includes(period)) {
    if (fixedPeriods?.includes(period) || !recommendedUs || period >= recommendedUs) return null;
    return message('建议降低采样频率至 {rate}，当前配置可能迟到', recommendedUs);
  }
  const fastest = fixedPeriods?.at(-1) ?? recommendedUs ?? periods.at(-1);
  if (!fastest) return workspaceNotice(locale, '没有可用的采样档位，请减少通道或调整调试时钟');
  if (period < fastest)
    return message('请降低采样频率至 {rate}，当前通道组合超出采样能力', fastest);
  // A long period can exceed the fixed scanner's counter. A lower
  // frequency would make it longer still.
  const next = periods.find(p => p < period) ?? fastest;
  return message('请改选 {rate}，当前调试时钟不支持此采样周期', next);
}

// Watch edits can take place outside the scope panel. Only retire a banner
// that we published ourselves, never an unrelated probe or debugger error.
let shownWarning: string | null = null;
export function reportScopeWarning(message: string | null) {
  const ui = useUiStore.getState();
  if (ui.errorBanner && ui.errorBanner !== shownWarning) return;
  if (ui.errorBanner !== message) ui.setErrorBanner(message);
  shownWarning = message;
}

export function checkWatchRate() {
  const session = useSessionStore.getState().probexSession;
  if (!session?.activeTransport) return;
  const plan = currentScopePlan();
  const locale = useI18nStore.getState().locale;
  const warning = plan.error ? null : scopeRateWarning(plan.rates, useUiStore.getState().samplePeriod, locale);
  // Edits in Watch only take effect on the next capture.
  reportScopeWarning(warning && session.streaming
    ? workspaceNotice(locale, '下次采集') + ' · ' + warning : warning);
}

export function selectScopePeriod(periodUs: number) {
  if (!allScopePeriods.includes(periodUs) || useSessionStore.getState().probexSession?.streaming) return;
  if (dispatchPopoutRpc({ op: 'selectScopePeriod', periodUs })) return;
  useUiStore.getState().setSamplePeriod(periodUs);
  reportScopeWarning(null);
}

export async function exportScopeRecording() {
  if (dispatchPopoutRpc({ op: 'exportScopeRecording' })) return;
  const recording = telemetryBus.scopeRecording;
  const banner = useUiStore.getState().setErrorBanner;
  if (!recording) return banner(workspaceNotice(useI18nStore.getState().locale, '没有可导出的采样记录'));
  try {
    const url = URL.createObjectURL(await recording.csv());
    const link = document.createElement('a');
    link.href = url;
    link.download = `probex-insight-raw-${Date.now()}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (error) {
    banner(String(error));
  }
}
