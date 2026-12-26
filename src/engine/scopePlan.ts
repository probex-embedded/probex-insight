// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, WatchVariable } from '../types/debugger';
import type { ProbeXDiscoveredSession } from './probeTypes';
import { scopeRatesFor } from './scopeRates';
import { ramPolicy } from './targetMemory';
import { isLiveScalarSymbol, scopeLayout, stoppedWatches, watchSpan, widthOf } from './watchTypes';

// Keep the chooser and the final request on the same physical read plan.
export function scopePlan(
  variables: WatchVariable[], chip: string, elf: ParsedElfImage, hart: number,
  session: ProbeXDiscoveredSession | null, liveRunningWatch: boolean,
) {
  const stopped = stoppedWatches(variables, chip, elf, hart);
  const scalar = variables.filter(w => !stopped.has(w.id) && isLiveScalarSymbol(elf, w.name, w.address, w.typeName));
  const watches = scalar.filter(w => w.plotEnabled);
  const valid = (w: WatchVariable) => {
    const { address, length } = watchSpan(w.address, widthOf(w.type));
    return !!ramPolicy(chip, address, length, hart);
  };
  const error = !watches.length || watches.length > 8 ? '请选择 1 至 8 个可实时读取的标量通道，停机刷新项不参与波形'
    : !watches.every(valid) ? '波形通道必须位于目标 RAM' : null;
  let layout = scopeLayout(error ? [] : watches);
  const active = session?.activeTransport;
  if (!error && liveRunningWatch && (active?.rv?.sba || active?.arch === 'ARM_CORTEX_M')) {
    // A paced stream owns the bus. Include unplotted live scalars within
    // the same firmware budget, without adding graph channels.
    for (const w of scalar) {
      if (w.plotEnabled || !valid(w)) continue;
      const next = scopeLayout([...watches, w]);
      if (next.spans.length <= 8 && next.bytes <= 64) {
        watches.push(w);
        layout = next;
      }
    }
  }
  const regions = layout.spans.map(({ address, length }) => ({ addr: address, bytes: length }));
  return { watches, layout, regions, error, rates: scopeRatesFor(session, regions) };
}
