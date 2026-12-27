// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'ghost'
  | 'accent'
  | 'success'
  | 'warning'
  | 'danger';

export type ControlSize = 'xs' | 'sm';

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'text-oz-on-accent bg-oz-accent hover:bg-oz-accent-hover border border-transparent font-medium shadow-xs',
  secondary:
    'text-oz-text bg-oz-canvas/80 hover:bg-oz-elevated border border-oz-border-strong',
  ghost:
    'text-oz-secondary hover:text-oz-text hover:bg-oz-elevated/85 border border-transparent',
  accent:
    'text-oz-accent-text bg-oz-accent-soft hover:bg-oz-accent/20 border border-oz-accent-border font-medium',
  success:
    'text-oz-success-text bg-oz-success-soft hover:bg-oz-success/20 border border-oz-success-border font-medium',
  warning:
    'text-oz-warning-text bg-oz-warning-soft hover:bg-oz-warning/20 border border-oz-warning-border font-medium',
  danger:
    'text-oz-danger-text bg-oz-danger-soft hover:bg-oz-danger/20 border border-oz-danger-border font-medium',
};

const SIZE_CLASSES: Record<ControlSize, string> = {
  xs: 'h-6 px-2 text-[11px] gap-1',
  sm: 'h-7 px-2.5 text-xs gap-1.5',
};

const ICON_SIZE_CLASSES: Record<ControlSize, string> = {
  xs: 'h-6 w-6',
  sm: 'h-7 w-7',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  active?: boolean;
  mono?: boolean;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'sm',
  active = false,
  mono = false,
  type = 'button',
  className = '',
  children,
  ...rest
}) => {
  const activeStyle = active
    ? 'bg-oz-accent-soft text-oz-accent-text border border-oz-accent-border'
    : VARIANT_CLASSES[variant];

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center rounded-md transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${SIZE_CLASSES[size]} ${activeStyle} ${mono ? 'font-mono tabular-nums' : ''} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
};

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  active?: boolean;
}

export const IconButton: React.FC<IconButtonProps> = ({
  variant = 'secondary',
  size = 'sm',
  active = false,
  type = 'button',
  className = '',
  children,
  ...rest
}) => {
  const activeStyle = active
    ? 'bg-oz-accent-soft text-oz-accent-text border border-oz-accent-border'
    : VARIANT_CLASSES[variant];

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center rounded-md transition-colors duration-150 shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${ICON_SIZE_CLASSES[size]} ${activeStyle} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
};
