// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';
import { ControlSize } from './Button';

const INPUT_SIZE_CLASSES: Record<ControlSize, string> = {
  xs: 'h-6 px-2 text-[11px]',
  sm: 'h-7 px-2.5 text-xs',
};

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: ControlSize;
  mono?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ size = 'sm', mono = true, className = '', ...rest }, ref) => {
    return (
      <input
        ref={ref}
        className={`rounded bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border hover:border-oz-border-strong focus:border-oz-accent transition-colors disabled:opacity-45 ${INPUT_SIZE_CLASSES[size]} ${mono ? 'font-mono tabular-nums' : ''} ${className}`}
        {...rest}
      />
    );
  }
);

Input.displayName = 'Input';
