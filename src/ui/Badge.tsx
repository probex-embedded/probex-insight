// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'text-oz-muted bg-oz-surface border-oz-border',
  accent: 'text-oz-accent-text bg-oz-accent-soft border-oz-accent-border',
  success: 'text-oz-success-text bg-oz-success-soft border-oz-success-border',
  warning: 'text-oz-warning-text bg-oz-warning-soft border-oz-warning-border',
  danger: 'text-oz-danger-text bg-oz-danger-soft border-oz-danger-border',
};

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  mono?: boolean;
}

export const Badge: React.FC<BadgeProps> = ({
  tone = 'neutral',
  mono = true,
  className = '',
  children,
  ...rest
}) => {
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] leading-none rounded border whitespace-nowrap shrink-0 ${TONE_CLASSES[tone]} ${mono ? 'font-mono tabular-nums' : ''} ${className}`}
      {...rest}
    >
      {children}
    </span>
  );
};
