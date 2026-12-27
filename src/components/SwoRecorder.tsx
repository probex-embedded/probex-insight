// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useId, useRef, useState } from 'react';
import { MIN_SWO_BAUD, swoBaudPresets, type SwoRecording, type SwoSink } from '../engine/protocol/swo';
import { useWorkspaceText } from '../i18n';
import { Input, TextButton } from '../ui';

export type RecordSwo = (baud: number, ms: number, signal: AbortSignal, receive: SwoSink) => Promise<SwoRecording>;

interface Props {
  record: RecordSwo;
  readLimit: () => Promise<number>;
  disabled: boolean;
}

export function SwoRecorder({ record, readLimit, disabled }: Props) {
  const tr = useWorkspaceText();
  const [baud, setBaud] = useState(2000000);
  const listId = useId();
  const [refresh, setRefresh] = useState(0);
  const [limit, setLimit] = useState<number>();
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
    setLimit(undefined);
    setError('');
    if (!disabled) {
      readLimit().then(max => {
        if (!cancelled) setLimit(max);
      }, e => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    }
    return () => {
      cancelled = true;
      current.current?.abort();
    };
  }, [disabled, readLimit, refresh]);

  const valid = limit !== undefined && Number.isInteger(baud) && baud >= MIN_SWO_BAUD && baud <= limit;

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
    <label>NRZ <Input type="number" min={MIN_SWO_BAUD} max={limit} list={listId} value={baud}
      disabled={busy || !limit} aria-invalid={!!limit && !valid}
      className="w-24" onChange={e => setBaud(e.currentTarget.valueAsNumber || 0)} /> baud</label>
    {limit && <>
      <datalist id={listId}>
        {swoBaudPresets(limit).map(rate => <option key={rate} value={rate} />)}
      </datalist>
      <span title={tr('具体速率由固件在启动时确认')}>{tr('探针上限')} {limit} baud</span>
    </>}
    <TextButton type="button" disabled={disabled || busy} onClick={() => setRefresh(n => n + 1)}>
      {tr('刷新速率')}
    </TextButton>
    <label><Input type="number" min={0} value={ms} disabled={busy}
      className="w-24" onChange={e => setMs(e.currentTarget.valueAsNumber || 0)} /> ms · {tr('0 表示持续采集')}</label>
    {picker.showSaveFilePicker && <label><input type="checkbox" checked={saveAll} disabled={busy}
      onChange={e => setSaveAll(e.currentTarget.checked)} /> {tr('全程写入文件')}</label>}
    {busy && <span>{total} B</span>}
    <TextButton type="button" disabled={!busy && (disabled || !valid)} className="text-oz-accent-text disabled:opacity-40"
      onClick={() => { if (busy) current.current?.abort(); else void start(); }}>
      {busy ? tr('停止采集') : tr('采集 SWO')}
    </TextButton>
    {trace && <TextButton type="button" onClick={save}>{trace.total > trace.data.length ? tr('导出最近 1 MiB') : tr('导出原始数据')} · {trace.total} B · {trace.baud} baud</TextButton>}
    <span role="status" className={error || (limit && !valid) ? 'text-oz-danger-text' : 'text-oz-muted'}>
      {error || (limit && !valid ? `${tr('波特率超出范围')} (${MIN_SWO_BAUD}–${limit})` :
        trace && !trace.data.length ? tr('未收到数据，请检查 SWO 接线和时钟') :
        tr('使用 SWD，关闭 CDC 串口并预先配置目标 ITM 输出'))}
    </span>
  </div>;
}
