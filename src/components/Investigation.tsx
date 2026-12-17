// SPDX-License-Identifier: BSD-3-Clause
import { useState } from 'react';
import { archive, exportEvidence, useEvidence } from '../controllers/mcpEvidence';
import { fingerprint } from '../controllers/mcpRam';
import { useDebugStore, useFirmwareStore, useSessionStore } from '../stores';
import { dockController } from '../workbench/dockController';
import { Button, Dialog, Select, TextButton } from '../ui';

export function Investigation({ zh, close }: { zh: boolean; close: () => void }) {
  const { rows, error } = useEvidence();
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState(false);
  const categories: Record<string, string> = {
    observation: '观测',
    verification: '验证',
    hypothesis: '假设',
    limitation: '待验证',
    conclusion: '结论',
  };
  const current = useFirmwareStore((s) => fingerprint(s.elf));
  const target = useSessionStore((s) => s.selectedChipId);
  const images = new Map(rows.filter((r) => r.image).map((r) => [r.image, r.elf]));
  return (
    <Dialog title={zh ? 'AI 调试调查' : 'AI Investigation'} onDismiss={close}>
      <div className="flex items-center gap-2 mb-3">
        <Select
          aria-label="ELF"
          className="min-w-0 flex-1"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="">
            {zh ? '全部镜像' : 'All images'} · {rows.length}
          </option>
          {[...images].map(([hash, name]) => (
            <option key={hash} value={hash}>
              {name} · {hash?.slice(0, 8)}
            </option>
          ))}
        </Select>
        <Button variant="secondary" onClick={exportEvidence}>
          {zh ? '导出' : 'Export'}
        </Button>
        <TextButton
          onClick={() => (confirm ? (archive(), setConfirm(false), setFilter('')) : setConfirm(true))}
        >
          {confirm ? (zh ? '确认清空' : 'Confirm') : zh ? '清空' : 'Clear'}
        </TextButton>
      </div>
      {error && (
        <p className="text-oz-danger-text">{zh ? '保存失败，请导出记录' : 'Save failed. Export records.'}</p>
      )}
      <ol className="max-h-[62vh] overflow-auto">
        {rows
          .filter((r) => !filter || r.image === filter)
          .map((r) => (
            <li key={r.id} className="py-2 border-t border-oz-border space-y-1 [overflow-wrap:anywhere]">
              <div className="text-oz-muted">
                {new Date(r.started).toLocaleString()} · {r.elf} · {r.image?.slice(0, 8)} · {r.elapsed} ms
              </div>
              <strong>
                {zh ? categories[r.category] : r.category} · {r.purpose}
              </strong>
              <div className={r.failed ? 'text-oz-danger-text' : 'text-oz-accent-text'}>{r.result}</div>
              {r.evidence && <div>{r.evidence}</div>}
              {r.image && r.image === current && r.target === target && r.pc && (
                <TextButton
                  onClick={() => {
                    useDebugStore.getState().setFocusAddress(Number(r.pc));
                    dockController.openOrFocusPanel('code-disasm');
                    close();
                  }}
                >
                  {zh ? '查看代码' : 'Show code'} · {r.pc}
                </TextButton>
              )}
              {r.comparison && (
                <table className="w-full text-left tabular-nums">
                  <caption>{r.comparison.images}</caption>
                  <thead>
                    <tr>
                      <th>{zh ? '线程' : 'Thread'}</th>
                      <th>{zh ? '栈大小 (B)' : 'Stack (B)'}</th>
                      <th>{zh ? '瞬时余量 (B)' : 'SP margin (B)'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.comparison.tasks.map((t) => (
                      <tr key={t.name}>
                        <td>{t.name}</td>
                        <td>
                          {t.before ?? '—'} → {t.after ?? '—'}
                        </td>
                        <td>
                          {t.marginBefore ?? '—'} → {t.marginAfter ?? '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <details>
                <summary className="cursor-pointer">
                  {zh ? '历史现场' : 'Historical snapshot'} · {r.action}
                </summary>
                <div className="font-mono">
                  {r.id} · {r.stopId}
                </div>
                <pre className="whitespace-pre-wrap break-all">{r.details}</pre>
              </details>
            </li>
          ))}
      </ol>
    </Dialog>
  );
}
