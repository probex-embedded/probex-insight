// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';
import { Input, type InputProps } from './Input';
import { Select, type SelectProps } from './Select';

// Size to the longest translation without duplicating the button's accessible
// name or textContent. All alternatives share a single grid cell.
export function StableLabel({ labels, index }: { labels: readonly string[]; index: number }) {
  return (
    <span className="inline-grid whitespace-nowrap">
      {labels.map((label, i) => i === index ? (
        <span key={i} className="col-start-1 row-start-1 text-center">{label}</span>
      ) : (
        <span key={i} aria-hidden="true" data-label={label}
          className="col-start-1 row-start-1 invisible before:content-[attr(data-label)]" />
      ))}
    </span>
  );
}

export const InlineEdit = (props: Omit<InputProps, 'size' | 'className'>) => (
  <Input {...props} size="xs" className="min-w-0 w-full max-w-32 text-right aria-invalid:border-oz-danger" />
);

export const MiniSelect = ({ className = '', ...props }: Omit<SelectProps, 'size'>) => (
  <Select {...props} size="xs" className={'min-w-0 max-w-full ' + className} />
);

export const TextButton = React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<'button'>>(
  ({ className = '', ...props }, ref) => (
    <button
      type="button"
      {...props}
      ref={ref}
      className={
        'rounded-xs enabled:cursor-pointer disabled:cursor-not-allowed focus-visible:outline-1 focus-visible:outline-oz-accent ' +
        className
      }
    />
  )
);
TextButton.displayName = 'TextButton';

type InputAttributes = Omit<React.ComponentPropsWithoutRef<'input'>, 'type'>;
export const Checkbox = ({ className = '', ...props }: InputAttributes) => (
  <input {...props} type="checkbox" className={'shrink-0 cursor-pointer accent-oz-accent ' + className} />
);
export const FileInput = React.forwardRef<HTMLInputElement, InputAttributes>((props, ref) => (
  <input {...props} hidden type="file" ref={ref} />
));
FileInput.displayName = 'FileInput';
