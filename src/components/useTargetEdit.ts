// SPDX-License-Identifier: BSD-3-Clause
import { useCallback, useEffect, useState } from 'react';
import { useDebugStore, useUiStore } from '../stores';

// Never carry an open editor across a change of owner, core or stop in a popout.
export function useTargetEdit<T>(empty: T) {
  const version = useDebugStore(s => s.popoutEditVersion);
  const [draft, setDraft] = useState({ version, value: empty });
  const set = useCallback((value: T) => setDraft({ version, value }), [version]);
  useEffect(() => {
    if (draft.version !== version && draft.value !== empty) {
      set(empty);
      useUiStore.getState().setErrorBanner('调试状态已改变，请重新编辑');
    }
  }, [draft, version, empty, set]);
  return [draft.version === version ? draft.value : empty, set] as const;
}
