// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';
import { ControlSize } from './Button';

const SELECT_SIZE_CLASSES: Record<ControlSize, string> = {
  xs: 'h-6 px-1.5 text-[11px]',
  sm: 'h-7 px-2 text-xs',
};

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: ControlSize;
  mono?: boolean;
}

export const Select: React.FC<SelectProps> = ({
  size = 'sm',
  mono = true,
  className = '',
  children,
  ...rest
}) => {
  return (
    <select
      className={`rounded bg-oz-canvas text-oz-text border border-oz-border-strong hover:border-oz-accent transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${SELECT_SIZE_CLASSES[size]} ${mono ? 'font-mono tabular-nums' : ''} ${className}`}
      {...rest}
    >
      {children}
    </select>
  );
};
