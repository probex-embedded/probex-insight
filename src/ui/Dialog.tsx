// SPDX-License-Identifier: BSD-3-Clause
import React, { useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './Button';
import { useI18n } from '../i18n';

export function Dialog({
  title,
  onDismiss,
  className,
  children,
  ...attributes
}: React.PropsWithChildren<{
  title: string;
  onDismiss: () => void;
  className?: string;
}>) {
  const ref = useRef<HTMLDialogElement>(null);
  const { locale } = useI18n();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      {...attributes}
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onDismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
      className={`m-auto ${className ?? 'w-[430px]'} max-w-[94vw] max-h-[88vh] overflow-auto rounded-lg border border-oz-border bg-oz-surface text-oz-text p-0 text-xs shadow-xl backdrop:bg-black/40`}
    >
      <div className="p-4">
        <header className="flex justify-between items-center mb-3">
          <strong>{title}</strong>
          <IconButton
            size="xs"
            variant="ghost"
            onClick={onDismiss}
            aria-label={locale === 'zh-CN' ? '关闭' : 'Close'}
          >
            <X className="size-4" />
          </IconButton>
        </header>
        {children}
      </div>
    </dialog>
  );
}
