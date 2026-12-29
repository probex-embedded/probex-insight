// SPDX-License-Identifier: BSD-3-Clause
import { useMemo } from 'react';
import { scopeRateWarning, selectScopePeriod } from '../controllers/scopeSampling';
import { scopePlan } from '../engine/scopePlan';
import { allScopePeriods, formatScopeRate, scopePeriodsUs } from '../engine/scopeRates';
import { useI18nStore, useWorkspaceText } from '../i18n';
import { useFrameValue } from '../panels/useFrameValue';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { Select } from '../ui';

export function useScopeRates() {
  const period = useUiStore(s => s.samplePeriod);
  const session = useSessionStore(s => s.probexSession);
  const chip = useSessionStore(s => s.selectedChipId);
  const hart = useSessionStore(s => s.activeCoreIndex);
  const elf = useFirmwareStore(s => s.elf);
  const live = useDebugStore(s => s.liveRunningWatch);
  const locale = useI18nStore(s => s.locale);
  const editing = !!session?.activeTransport && !session.streaming;
  const watches = useFrameValue(s => editing ? s.snapshot.watchVariables : null, editing);
  const rates = useMemo(() => watches
    ? scopePlan(watches, chip, elf, hart, session, live).rates : { periods: scopePeriodsUs },
    [watches, chip, elf, hart, session, live]);
  const periods: readonly number[] = session?.streaming ? [period] : rates.periods;
  return { period, periods, blocked: !periods.includes(period),
    warning: session?.streaming ? null : scopeRateWarning(rates, period, locale), streaming: !!session?.streaming };
}

export function ScopeRateSelect({ rates, showPeriod = false }: { rates: ReturnType<typeof useScopeRates>; showPeriod?: boolean }) {
  const tr = useWorkspaceText();
  return (
    <Select
      size={showPeriod ? 'sm' : 'xs'}
      aria-label={showPeriod ? tr('采样周期') : tr('采样频率')}
      disabled={rates.streaming}
      value={rates.period}
      aria-invalid={rates.blocked}
      title={rates.warning ?? undefined}
      onChange={e => selectScopePeriod(+e.target.value)}
    >
      {allScopePeriods.filter(us => (scopePeriodsUs as readonly number[]).includes(us) || rates.periods.includes(us) || rates.period === us).map(us => {
        const label = formatScopeRate(1e6 / us);
        return (
          <option key={us} value={us} disabled={!rates.periods.includes(us)}>
            {showPeriod ? +us.toFixed(3) + ' µs (' + label + ')' : label}
          </option>
        );
      })}
    </Select>
  );
}
