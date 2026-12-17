// SPDX-License-Identifier: BSD-3-Clause

export interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className = '',
}: SegmentedControlProps<T>) {
  return (
    <div
      className={`inline-flex items-center gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border shrink-0 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => onChange(opt.id)}
            className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
              active
                ? 'bg-oz-elevated text-oz-accent-text'
                : 'text-oz-muted hover:text-oz-text'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
