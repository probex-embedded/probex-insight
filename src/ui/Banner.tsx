// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';

export type BannerTone = 'info' | 'warning' | 'danger';

const BANNER_CLASSES: Record<BannerTone, string> = {
  info: 'bg-oz-accent-soft border-oz-accent-border text-oz-accent-text',
  warning: 'bg-oz-warning-soft border-oz-warning-border text-oz-warning-text',
  danger: 'bg-oz-danger-soft border-oz-danger-border text-oz-danger-text',
};

export interface BannerProps {
  tone?: BannerTone;
  role?: 'status' | 'alert' | 'alertdialog';
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export const Banner: React.FC<BannerProps> = ({
  tone = 'info',
  role = 'status',
  icon,
  actions,
  children,
  className = '',
}) => {
  return (
    <div
      role={role}
      className={`px-4 py-1.5 border-b flex items-center justify-between gap-3 text-xs shrink-0 ${BANNER_CLASSES[tone]} ${className}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {icon && <span className="shrink-0">{icon}</span>}
        <div className="min-w-0">{children}</div>
      </div>
      {actions && <div className="flex items-center gap-1.5 shrink-0">{actions}</div>}
    </div>
  );
};
