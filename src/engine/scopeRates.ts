// SPDX-License-Identifier: BSD-3-Clause
// Both probe protocols encode the requested period in whole microseconds.
export const scopePeriodsUs = [10_000, 2_000, 1_000, 500, 250, 200, 100, 50, 40, 25, 20, 10, 8, 5] as const;

export function formatScopeRate(hz: number): string {
  return hz >= 1_000 ? `${hz / 1_000} KHz` : `${hz} Hz`;
}
