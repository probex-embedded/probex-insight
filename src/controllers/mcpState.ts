// SPDX-License-Identifier: BSD-3-Clause
import { type QueryName } from './mcpQueryController';
import type { QueryArgs } from '../engine/mcpQueries';
import { type Inspection } from '../engine/stopDiagnostics';
import { type GoalKind, type GoalStrategy } from '../engine/mcpGoal';
import { create } from 'zustand';
import { useI18nStore } from '../i18n';
import type { PanelId } from '../workbench/panelRegistry';

export type Command = {
  id: string;
  peer: string;
  lan: boolean;
  index?: number;
  plan?: { purpose: string; index: number; total: number; expectedPc: string };
  name:
    | Inspection
    | QueryName
    | 'insight_capabilities'
    | 'insight_restart'
    | 'insight_download'
    | 'insight_monitor'
    | 'insight_stack_usage'
    | 'insight_batch'
    | 'insight_health_monitor'
    | 'insight_watchpoint'
    | 'insight_compare'
    | 'insight_run_until'
    | 'insight_session'
    | 'insight_show'
    | 'insight_snapshot'
    | 'insight_until'
    | 'insight_step'
    | 'insight_symbol'
    | 'insight_report';
  args: QueryArgs & {
    purpose: string;
    mode?: 'inst' | 'sourceInto' | 'over' | 'out';
    panel?: PanelId;
    view?: 'registers' | 'locals' | 'stack';
    stopId?: string;
    symbol?: string;
    finding?: string;
    category?: string;
    image?: string;
    also?: { kind: string; target: string }[];
    counter?: string;
    task?: number;
    spBelow?: number;
    mask?: number;
    value?: number;
    fromEvidence?: string;
    toEvidence?: string;
    condition?: string;
    maxEvents?: number;
    kind?: GoalKind | 'write' | 'exception' | 'watchpoint';
    timeoutMs?: number;
    fromStopId?: string;
    target?: string;
    maxSteps?: number;
    strategy?: GoalStrategy;
  };
};
export type Activity = {
  id: string;
  peer: string;
  action: string;
  purpose: string;
  result?: string;
  failed?: boolean;
  started: number;
  elapsed?: number;
  evidence?: string;
  report: boolean;
};
export type Config = { url: string; headers: { Authorization: string } };
export type Endpoint = { configs: Config[]; certificate: string | null };
export type McpStats = { requests: number; denied: number; peer: string | null };
export type Host = {
  invoke<T>(name: string, args?: object): Promise<T>;
  transformCallback(cb: (e: { message?: Command }) => void): number;
  unregisterCallback(id: number): void;
};
export const host = () => (globalThis as { __TAURI_INTERNALS__?: Host }).__TAURI_INTERNALS__!;
export const useMcp = create<{
  cancelRun?: () => void;
  endpoint?: Endpoint;
  control: boolean;
  lanControl: boolean;
  hardware: boolean;
  ram?: boolean;
  record?: boolean;
  history: Activity[];
  configuring: boolean;
}>(() => ({ control: false, lanControl: false, hardware: false, history: [], configuring: false }));
export const text = (zh: string, en: string) => (useI18nStore.getState().locale === 'zh-CN' ? zh : en);
export const hex = (n: number) => '0x' + (n >>> 0).toString(16).padStart(8, '0');
