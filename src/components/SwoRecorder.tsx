// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useId, useRef, useState } from 'react';
import {
  MIN_SWO_BAUD, swoBaudPresets, swoBaudSupported,
  type SwoCapabilities, type SwoRecording, type SwoSink,
} from '../engine/protocol/swo';
import type { SramWindow } from '../engine/nativeSwo';
import { planSwo, type SwoPlan } from '../engine/swoPlan';
import { legacySwoSetup, type NativeSwoProfile, type SwoTargetPreview } from '../engine/swoTarget';
import { useWorkspaceText } from '../i18n';
import { Input, Select, TextButton } from '../ui';

export type RecordSwo = (
  baud: number, ms: number, signal: AbortSignal, receive: SwoSink, target?: SwoTargetPreview, memory?: SramWindow,
) => Promise<SwoRecording>;
export type PreviewSwoTarget = (baud: number, traceClockHz: number, signal: AbortSignal, memory?: SramWindow) => Promise<SwoTargetPreview>;

interface Props {
  setup?: NativeSwoProfile;
  ramStart?: number;
  record: RecordSwo;
  readCapabilities: () => Promise<SwoCapabilities>;
  previewTarget?: PreviewSwoTarget;
  disabled: boolean;
  plan?: typeof planSwo;
}

function DividerPreview({ baud, caps, plan }: {
  baud: number;
  caps: SwoCapabilities | undefined;
  plan: typeof planSwo;
}) {
  const tr = useWorkspaceText();
  const [clock, setClock] = useState('');
  const [maxDivisor, setMaxDivisor] = useState('');
  const [result, setResult] = useState<SwoPlan | string>();
  const [pending, setPending] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    setResult(undefined);
    setPending(false);
    return () => { revision.current++; };
  }, [baud, caps, clock, maxDivisor, plan]);

  const valid = [Number(clock), Number(maxDivisor)].every(n => Number.isInteger(n) && n > 0 && n <= 0xffff_ffff);
  const calculate = async () => {
    if (!caps || !valid || pending) return;
    const id = revision.current;
    setPending(true);
    try {
      const preview = await plan({
        requested_baud: baud, max_baud: caps.max_baud,
        trace_clock_hz: Number(clock), max_divisor: Number(maxDivisor),
      });
      if (revision.current === id) setResult(preview);
    } catch (e) {
      if (revision.current === id) setResult(e instanceof Error ? e.message : String(e));
    } finally {
      if (revision.current === id) setPending(false);
    }
  };

  return <details className="basis-full">
    <summary className="w-fit cursor-pointer text-oz-secondary">{tr('目标分频预览（只读）')}</summary>
    <p className="my-1 text-oz-muted">{tr('按整数分频估算。请填写目标跟踪时钟（非 SWCLK）和最大分频系数。预览不会写入目标或更改接收速率。')}</p>
    <div className="flex flex-wrap items-center gap-2">
      <label>Trace Clock <Input type="number" min={1} max={0xffff_ffff} className="w-32"
        value={clock} onChange={e => setClock(e.currentTarget.value)} /> Hz</label>
      <label>{tr('最大分频系数')} <Input type="number" min={1} max={0xffff_ffff} className="w-28"
        value={maxDivisor} onChange={e => setMaxDivisor(e.currentTarget.value)} /></label>
      <TextButton type="button" disabled={!caps || !valid || pending} onClick={() => void calculate()}>
        {tr('计算分频')}
      </TextButton>
      <span role="status" className={typeof result === 'string' ? 'text-oz-danger-text' : 'text-oz-secondary'}>
        {typeof result === 'string' ? result : result &&
          <>{tr('分频系数')} {result.divisor} · {tr('预计目标输出')} {result.target_baud} baud</>}
      </span>
    </div>
  </details>;
}

function TargetChanges({ preview }: { preview: SwoTargetPreview }) {
  const tr = useWorkspaceText();
  const { baud, edits } = preview.plan;
  const hex = (value: number) => '0x' + (value >>> 0).toString(16).padStart(8, '0');
  const error = (preview.traceClockHz / baud.divisor! / baud.requested_baud - 1) * 100;
  return <div data-swo-changes className="min-w-0 space-y-1">
    <p>{tr('请求速率')} {baud.requested_baud} baud · {tr('预计目标输出')} {baud.target_baud} baud ·{' '}
      {tr('分频系数')} {baud.divisor} · {tr('预计误差')} {error.toFixed(3)}%</p>
    {preview.clockInput && <p>{preview.clockInput[0]} {preview.traceClockHz} Hz ÷ {preview.clockInput[1]} →{' '}
      TPIU {preview.traceClockHz / preview.clockInput[1]} Hz ÷ {baud.divisor! / preview.clockInput[1]}</p>}
    <dl className="max-h-36 overflow-auto rounded border border-oz-border bg-oz-canvas font-mono">
      {preview.route?.map(field => (
        <div key={field.address} className="flex flex-wrap justify-between gap-x-3 px-2 py-1">
          <dt>DFP · AP{field.ap} · {field.width} bit · {hex(field.address)}</dt>
          <dd>{tr('掩码')} {hex(field.mask)} → {hex(field.value)}</dd>
        </div>
      ))}
      {edits.map(edit => (
        <div key={edit.address} className="flex flex-wrap justify-between gap-x-3 px-2 py-1">
          <dt>{edit.name} · {hex(edit.address)}</dt>
          <dd>{tr('掩码')} {hex(edit.mask)} · {hex(edit.before)} → {hex(edit.after)}</dd>
        </div>
      ))}
    </dl>
    {preview.setupNote && <p>{tr(preview.setupNote)}</p>}
    {preview.gated && !preview.setupNote && <p className="text-oz-warning-text">
      {tr('TRCENA 关闭，ITM/TPIU 原值未知。确认后先开启 TRCENA，再读取并保存 ACPR、SPPR、FFCR、ITM_TER 和 ITM_TCR 的原值，配置 NRZ 与 ITM0。若已占用则退出。')}
    </p>}
  </div>;
}

function TargetSetup({ baud, caps, previewTarget, start, setup, memory }: {
  setup?: NativeSwoProfile;
  memory?: SramWindow;
  baud: number;
  caps?: SwoCapabilities;
  previewTarget?: PreviewSwoTarget;
  start: (target: SwoTargetPreview, controller: AbortController) => Promise<void>;
}) {
  const tr = useWorkspaceText();
  const [clock, setClock] = useState('');
  const labels = setup ?? legacySwoSetup;
  const { maxClock } = labels;
  const [preview, setPreview] = useState<SwoTargetPreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const approval = useRef<AbortController | null>(null);
  useEffect(() => {
    setPreview(undefined);
    setConfirmed(false);
    setPending(false);
    setError('');
    return () => {
      approval.current?.abort();
      approval.current = null;
    };
  }, [baud, clock, caps, previewTarget, setup, memory?.address, memory?.words]);

  const hz = Number(clock);
  const validClock = Number.isInteger(hz) && hz > 0 && hz <= maxClock;
  const ready = !!caps && !!previewTarget && validClock;
  const inspect = async () => {
    if (!ready || !previewTarget || pending) return;
    approval.current?.abort();
    const controller = new AbortController();
    approval.current = controller;
    setPending(true);
    setPreview(undefined);
    setConfirmed(false);
    setError('');
    try {
      const next = await previewTarget(baud, hz, controller.signal, memory);
      if (next.traceClockHz !== hz || next.plan.baud.requested_baud !== baud ||
          !next.plan.baud.divisor || !next.plan.baud.target_baud) throw Error(tr('预检结果与请求不符'));
      if (!controller.signal.aborted) setPreview(next);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      controller.abort();
    } finally {
      if (approval.current === controller) setPending(false);
    }
  };

  return <div className="min-w-0 basis-full space-y-1.5 border-t border-oz-border py-1">
    <p>{labels.title}</p>
    <p className="text-oz-muted">{tr('填写实际跟踪时钟（非 SWCLK）。操作不停核。运行时换频会影响解码，断连或寄存器被改写可能导致恢复失败。')}</p>
    <div className="flex flex-wrap items-center gap-2">
      <label>{labels.clockLabel} <Input data-swo-clock type="number" min={1} max={maxClock}
        aria-invalid={!!clock && !validClock} className="w-32" value={clock} onChange={e => setClock(e.currentTarget.value)} /> Hz</label>
      {clock && !validClock && <span className="text-oz-danger-text">1–{maxClock} Hz</span>}
      <TextButton data-swo-inspect type="button" disabled={!ready || pending}
        onClick={() => void inspect()}>{tr('只读预检')}</TextButton>
      {!previewTarget && <span>{tr('当前无法配置目标。请检查 SWD 连接和占用情况。')}</span>}
      {error && <span role="alert" className="break-all text-oz-danger-text">{error}</span>}
    </div>
    {ready && preview && <>
      <TargetChanges preview={preview} />
      <label className="flex items-start gap-1.5">
        <input data-swo-authorize type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        {tr(labels.consent)}
      </label>
    </>}
    <TextButton data-swo-capture type="button" className="text-oz-accent-text"
      disabled={!ready || !preview || !confirmed}
      onClick={() => {
        if (!ready || !preview || !confirmed || !approval.current) return;
        // Transfer ownership before the busy state unmounts this form.
        const controller = approval.current;
        approval.current = null;
        setPreview(undefined);
        setConfirmed(false);
        void start(preview, controller);
      }}>
      {tr('配置目标并采集')}
    </TextButton>
  </div>;
}

export function SwoRecorder({ setup, ramStart, record, readCapabilities, previewTarget, disabled, plan = planSwo }: Props) {
  const tr = useWorkspaceText();
  const [baud, setBaud] = useState(2000000);
  const listId = useId();
  const [refresh, setRefresh] = useState(0);
  const [caps, setCaps] = useState<SwoCapabilities>();
  const [ms, setMs] = useState(0);
  const [total, setTotal] = useState(0);
  const [saveAll, setSaveAll] = useState(false);
  const picker = window as Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle> };
  const [trace, setTrace] = useState<SwoRecording>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [configure, setConfigure] = useState(false);
  const [concurrent, setConcurrent] = useState(false);
  const [address, setAddress] = useState('');
  const [words, setWords] = useState(1);
  const canRead = ramStart !== undefined && (!configure || !!setup);
  const defaultAddress = ramStart === undefined ? '' : '0x' + ramStart.toString(16);
  const memory = canRead && concurrent ? { address: Number(address || defaultAddress), words } : undefined;
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    let cancelled = false;
    setCaps(undefined);
    if (!disabled) {
      setError('');
      readCapabilities().then(reply => {
        if (!cancelled) setCaps(reply);
      }, e => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    }
    return () => {
      cancelled = true;
      current.current?.abort();
    };
  }, [disabled, readCapabilities, refresh]);

  const rates = caps?.rates;
  const valid = caps !== undefined && swoBaudSupported(caps, baud);
  const invalidRate = caps && !valid && (rates
    ? tr('探针不支持此波特率，请选择可用速率')
    : `${tr('波特率超出范围')} (${MIN_SWO_BAUD}–${caps.max_baud})`);

  const start = async (target?: SwoTargetPreview, controller = new AbortController()) => {
    if (current.current || disabled || !valid || configure !== !!target || (target && !previewTarget)) {
      controller.abort();
      return;
    }
    current.current = controller;
    setError('');
    setTrace(undefined);
    setBusy(true);
    setTotal(0);
    let file: FileSystemWritableFileStream | undefined;
    try {
      if (saveAll && picker.showSaveFilePicker) {
        const handle = await picker.showSaveFilePicker({ suggestedName: 'probex-' + Date.now() + '.swo' });
        if (controller.signal.aborted) return;
        file = await handle.createWritable();
      }
      if (controller.signal.aborted) {
        await file?.abort();
        return;
      }
      let refreshed = performance.now();
      const recording = await record(baud, ms, controller.signal, (chunk, count) => {
        if (performance.now() - refreshed >= 100) {
          setTotal(count);
          refreshed = performance.now();
        }
        if (file && chunk.length) return file.write(chunk.slice());
      }, target, target ? undefined : memory);
      setTrace(recording);
      await file?.close();
    } catch (e) {
      // Revoke unconsumed consent before waiting for file cleanup.
      if (target) controller.abort();
      await file?.abort().catch(() => {});
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      current.current = null;
      setBusy(false);
    }
  };

  const save = (data: Uint8Array<ArrayBuffer>, extension: string) => {
    const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'probex-' + Date.now() + extension;
    link.click();
    URL.revokeObjectURL(url);
  };

  return <div className="flex flex-wrap items-center gap-2 border-b border-oz-border px-3 py-1 text-[11px]">
    {(previewTarget && !disabled && caps) || configure ? (
      <label className="inline-flex items-center gap-1">
        <input data-swo-configure type="checkbox" checked={configure} disabled={busy || (!configure && disabled)}
          onChange={e => setConfigure(e.target.checked)} />
        {tr('配置目标并采集')}
      </label>
    ) : null}
    {canRead && <div className="flex flex-wrap items-center gap-2">
      <label><input disabled={busy} type="checkbox" checked={concurrent} onChange={e => setConcurrent(e.target.checked)} /> {tr('SWD 并发循环读 RAM')}</label>
      {concurrent && <>
        <label>{tr('采样地址')} <Input disabled={busy} placeholder={defaultAddress} value={address} className="w-32" onChange={e => setAddress(e.target.value)} /></label>
        <label>{tr('最大字数')} <Input disabled={busy} type="number" min={1} value={words} className="w-20" onChange={e => setWords(e.target.valueAsNumber || 0)} /></label>
      </>}
    </div>}
    {!configure && <span>{tr('被动监听')}</span>}
    <label>NRZ {tr('请求速率')} <Input type="number" min={rates?.min_baud ?? MIN_SWO_BAUD}
      max={caps?.max_baud} list={listId} value={baud} disabled={busy || !caps} aria-invalid={!!invalidRate}
      className="w-32" onChange={e => setBaud(e.currentTarget.valueAsNumber || 0)} /> baud</label>
    {caps && <>
      <datalist id={listId}>
        {swoBaudPresets(caps).map(rate => <option key={rate} value={rate} />)}
      </datalist>
      {!rates && <span title={tr('具体速率由固件在启动时确认')}>{tr('探针上限')} {caps.max_baud} baud</span>}
      {rates && rates.continuous_max_baud > 0 &&
        <span>{tr('连续范围')} {rates.min_baud}–{rates.continuous_max_baud} baud</span>}
      {rates && rates.discrete_bauds.length > 0 && (
        <label>{rates.continuous_max_baud ? tr('额外档位') : tr('仅限以下档位')}{' '}
          <Select size="xs" disabled={busy} className="w-36"
            value={rates.discrete_bauds.includes(baud) ? baud : ''}
            onChange={e => setBaud(Number(e.currentTarget.value))}>
            <option disabled value="">{tr('选择速率')} ({rates.discrete_bauds.length})</option>
            {rates.discrete_bauds.map(rate => <option key={rate} value={rate}>{rate} baud</option>)}
          </Select>
        </label>
      )}
    </>}
    <TextButton type="button" data-swo-refresh disabled={disabled || busy} onClick={() => setRefresh(n => n + 1)}>
      {tr('刷新速率')}
    </TextButton>
    <label><Input type="number" min={0} value={ms} disabled={busy}
      className="w-24" onChange={e => setMs(e.currentTarget.valueAsNumber || 0)} /> ms · {tr('0 表示持续采集')}</label>
    {picker.showSaveFilePicker && <label><input type="checkbox" checked={saveAll} disabled={busy}
      onChange={e => setSaveAll(e.currentTarget.checked)} /> {tr('全程写入文件')}</label>}
    {busy && <span>{total} B</span>}
    {configure && !busy ? (
      <TargetSetup setup={setup} memory={memory} key={refresh} baud={baud} caps={valid && !disabled ? caps : undefined} previewTarget={previewTarget} start={start} />
    ) : <TextButton data-swo-capture type="button" disabled={!busy && (disabled || !valid)} className="text-oz-accent-text disabled:opacity-40"
      onClick={() => { if (busy) current.current?.abort(); else void start(); }}>
      {busy ? tr('停止采集') : tr('采集 SWO')}
    </TextButton>}
    {trace && <>
      <span>{tr('接收器已释放')}</span>
      {trace.swd && <span>SWD {trace.swd.bytes} B · {trace.swd.mbps.toFixed(3)} MB/s
        {trace.swd.snapshot.length > 0 && <TextButton type="button" onClick={() => save(trace.swd!.snapshot, '.bin')}>
          {tr('导出最后一次 RAM 读取')} · 0x{trace.swd.address.toString(16)} · {trace.swd.snapshot.length} B
        </TextButton>}
      </span>}
      {trace.targetRestored === true && <span>{trace.traceRetained
        ? tr('已恢复本次改动，保留共享的 TRCENA') : tr('目标寄存器已恢复')}</span>}
      {trace.targetRestored === false && <span className="text-oz-danger-text">{tr('目标恢复未确认')}</span>}
      <span>{tr('上次采集接收器回报')} {trace.baud} baud</span>
      <TextButton type="button" onClick={() => save(trace.data, '.swo')}>{trace.total > trace.data.length ? tr('导出最近 1 MiB') : tr('导出原始数据')} · {trace.total} B</TextButton>
    </>}
    <span role="status" className={error || invalidRate ? 'text-oz-danger-text' : 'text-oz-muted'}>
      {error || invalidRate || (trace && !trace.data.length ? tr('未收到数据，请检查 SWO 接线和时钟') :
        !configure && tr('使用 SWD，关闭 CDC 串口并预先配置目标 ITM 输出'))}
    </span>
    {!configure && <DividerPreview baud={baud} caps={valid && !disabled && !busy ? caps : undefined} plan={plan} />}
  </div>;
}
