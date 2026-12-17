// SPDX-License-Identifier: BSD-3-Clause
import { windowTop } from '../engine/codeNavigation';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface VirtualListProps<T> {
  items: readonly T[];
  rowHeight: number;
  overscan?: number;
  focusIndex?: number;
  focusRevision?: number;
  initialTop?: number;
  onViewportScroll?: (top: number) => void;
  className?: string;
  emptyState?: React.ReactNode;
  getKey?: (item: T, index: number) => React.Key;
  renderRow: (item: T, index: number) => React.ReactNode;
}

export function VirtualList<T>({
  items,
  rowHeight,
  overscan = 14,
  focusIndex, focusRevision = 0, initialTop = 0, onViewportScroll,
  className = '',
  emptyState,
  getKey,
  renderRow,
}: VirtualListProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [viewportH, setViewportH] = useState(420);
  const appliedTop = useRef(0);
  const [position, setPosition] = useState({ top: initialTop, focus: -1, height: 0, row: 0, focusRevision });
  const totalHeight = items.length * rowHeight;
  let scrollTop = position.top;
  if (focusIndex !== undefined && (position.focus !== focusIndex || position.focusRevision !== focusRevision ||
      position.height !== viewportH || position.row !== rowHeight)) {
    scrollTop = windowTop(scrollTop, focusIndex, rowHeight, viewportH, items.length);
    setPosition({ top: scrollTop, focusRevision, focus: focusIndex, height: viewportH, row: rowHeight });
  }

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportH(el.clientHeight);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || focusIndex === undefined) return;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (appliedTop.current !== scrollTop) {
      appliedTop.current = scrollTop;
      el.scrollTop = scrollTop;
    }
  }, [focusIndex, focusRevision, rowHeight, viewportH]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    appliedTop.current = el.scrollTop;
    onViewportScroll?.(el.scrollTop);
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (el !== containerRef.current) return;
      const top = el.scrollTop;
      setPosition(prev => prev.top === top ? prev : { ...prev, top });
    });
  }, [onViewportScroll]);

  if (items.length === 0 && emptyState) {
    return <div className={className}>{emptyState}</div>;
  }

  const startIdx = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const visibleCount = Math.ceil(viewportH / rowHeight) + overscan * 2;
  const endIdx = Math.min(items.length, startIdx + visibleCount);

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className={`overflow-y-auto relative ${className}`}
    >
      <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
        <div
          style={{
            position: 'absolute',
            top: `${startIdx * rowHeight}px`,
            left: 0,
            right: 0,
          }}
        >
          {items.slice(startIdx, endIdx).map((item, offset) => {
            const index = startIdx + offset;
            return (
              <div
                key={getKey ? getKey(item, index) : index}
                style={{ height: `${rowHeight}px` }}
              >
                {renderRow(item, index)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
