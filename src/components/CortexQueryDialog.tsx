// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useState } from 'react';
import { useSessionStore } from '../stores';
import { useWorkspaceText } from '../i18n';
import { Button, Input } from '../ui';

function parseValue(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const parsed = /^0x[0-9a-f]+$/i.test(text) ? Number.parseInt(text.slice(2), 16) : Number(text);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export const CortexQueryDialog: React.FC = () => {
  const tr = useWorkspaceText();
  const pending = useSessionStore((s) => s.cortexQuery);
  const answer = useSessionStore((s) => s.answerCortexQueryDialog);
  const [value, setValue] = useState('');
  const [remainingMs, setRemainingMs] = useState(0);

  useEffect(() => {
    setValue('');
    if (!pending) return;
    const update = () => {
      const remaining = Math.max(0, pending.query.deadlineMs - Date.now());
      setRemainingMs(remaining);
      if (remaining === 0) answer(null);
    };
    update();
    const timer = globalThis.setInterval(update, 250);
    return () => globalThis.clearInterval(timer);
  }, [pending, answer]);

  if (!pending) return null;
  const { query } = pending;
  const parsed = parseValue(value);
  const validValue = parsed !== null;
  const seconds = Math.ceil(remainingMs / 1000);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tr('DFP 烧录脚本查询')}
      className="fixed inset-0 z-[100] bg-black/50 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded border border-oz-border-strong bg-oz-panel shadow-xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-oz-text">{tr('DFP 烧录脚本查询')}</h2>
          <span className="text-[11px] font-mono text-oz-muted">
            {seconds > 0 ? `${tr('剩余')} ${seconds}s` : tr('已过期')}
          </span>
        </div>
        <p className="text-xs text-oz-secondary whitespace-pre-wrap break-words">{query.message}</p>
        {query.kind === 'choices' ? (
          <div className="flex flex-wrap gap-2">
            {query.choices.map((choice) => (
              <Button
                key={choice}
                variant={choice === query.defaultValue ? 'accent' : 'secondary'}
                size="xs"
                onClick={() => answer(choice)}
              >
                {choice}
              </Button>
            ))}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Input
              aria-label={tr('查询数值')}
              className="h-8 flex-1 font-mono"
              placeholder={query.defaultValue !== null ? String(query.defaultValue) : '0x...'}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && validValue) answer(parsed);
                if (event.key === 'Escape') answer(null);
              }}
            />
            <Button
              variant="accent"
              size="xs"
              disabled={!validValue}
              onClick={() => validValue && answer(parsed)}
            >
              {tr('确认')}
            </Button>
          </div>
        )}
        <div className="flex justify-end">
          <Button variant="ghost" size="xs" onClick={() => answer(null)}>
            {tr('取消烧录')}
          </Button>
        </div>
      </div>
    </div>
  );
};
