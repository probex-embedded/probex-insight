// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useId, useRef, useState } from 'react';
import {
  MIN_SWO_BAUD, swoBaudPresets, swoBaudSupported,
  type SwoCapabilities, type SwoRecording, type SwoSink,
} from '../engine/protocol/swo';
import { planSwo, type SwoPlan } from '../engine/swoPlan';
import { useWorkspaceText } from '../i18n';
import { Input, Select, TextButton } from '../ui';

export type RecordSwo = (baud: number, ms: number, signal: AbortSignal, receive: SwoSink) => Promise<SwoRecording>;

interface Props {
  record: RecordSwo;
  readCapabilities: () => Promise<SwoCapabilities>;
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

export function SwoRecorder({ record, readCapabilities, disabled, plan = planSwo }: Props) {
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
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    let cancelled = false;
    setCaps(undefined);
    setError('');
    if (!disabled) {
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

  const start = async () => {
    if (current.current || disabled || !valid) return;
    const controller = new AbortController();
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
      let refreshed = performance.now();
      const recording = await record(baud, ms, controller.signal, (chunk, count) => {
        if (performance.now() - refreshed >= 100) {
          setTotal(count);
          refreshed = performance.now();
        }
        if (file && chunk.length) return file.write(chunk.slice());
      });
      await file?.close();
      setTrace(recording);
    } catch (e) {
      await file?.abort().catch(() => {});
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      current.current = null;
      setBusy(false);
    }
  };

  const save = () => {
    if (!trace) return;
    const url = URL.createObjectURL(new Blob([trace.data], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'probex-' + Date.now() + '.swo';
    link.click();
    URL.revokeObjectURL(url);
  };

  return <div className="flex flex-wrap items-center gap-2 border-b border-oz-border px-3 py-1 text-[11px]">
    <span>{tr('被动监听')}</span>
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
    <TextButton data-swo-capture type="button" disabled={!busy && (disabled || !valid)} className="text-oz-accent-text disabled:opacity-40"
      onClick={() => { if (busy) current.current?.abort(); else void start(); }}>
      {busy ? tr('停止采集') : tr('采集 SWO')}
    </TextButton>
    {trace && <>
      <span>{tr('上次采集接收器回报')} {trace.baud} baud</span>
      <TextButton type="button" onClick={save}>{trace.total > trace.data.length ? tr('导出最近 1 MiB') : tr('导出原始数据')} · {trace.total} B</TextButton>
    </>}
    <span role="status" className={error || invalidRate ? 'text-oz-danger-text' : 'text-oz-muted'}>
      {error || invalidRate || (trace && !trace.data.length ? tr('未收到数据，请检查 SWO 接线和时钟') :
        tr('使用 SWD，关闭 CDC 串口并预先配置目标 ITM 输出'))}
    </span>
    <DividerPreview baud={baud} caps={valid && !disabled && !busy ? caps : undefined} plan={plan} />
  </div>;
}
