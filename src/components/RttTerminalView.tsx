// SPDX-License-Identifier: BSD-3-Clause
import { SwoRecorder, type PreviewSwoTarget, type RecordSwo } from './SwoRecorder';
import type { SwoCapabilities } from '../engine/protocol/swo';
import { Download, RefreshCw, Search, Send, Trash2 } from 'lucide-react';
import { rttPollPeriods } from '../engine/rttPoll';
import React, { useMemo, useState } from 'react';
import { useWorkspaceText } from '../i18n';
import { RttLogEntry, SwoItmPacket, UiDensity } from '../types/debugger';
import { IconButton, Input, Select, StableLabel, TextButton } from '../ui';

import {
  isNativeSerialAvailable,
  rawTermios,
  listNativeSerialPorts,
  NativeSerialSession,
  SerialPortDescriptor,
} from '../engine/nativeSerial';
import { useI18n } from '../i18n';

const TerminalScreen = React.lazy(() => import('./TerminalScreen'));

function LogTime({ ms }: { ms: number }) {
  return (
    <span className="text-oz-faint text-right tabular-nums whitespace-nowrap" title={ms + 'ms'}>
      {Number(ms.toFixed(3))}ms
    </span>
  );
}

interface Props {
  density: UiDensity;
  rttLogs: RttLogEntry[];
  onSendRttCommand?: (cmd: string, channel: 0 | 1, raw?: boolean) => void;
  onClearRttLogs: () => void;
  terminalChannel: 0 | 1;
  onRttChannel: (channel: 0 | 1) => void;
  period: number;
  onPeriod: (period: number) => void;
  isHardwareAttached?: boolean;
  rttAutoPoll?: boolean;
  onToggleRttAutoPoll?: () => void;
  showSwo?: boolean;
  swoPackets?: SwoItmPacket[];
  onClearSwo?: () => void;
  recordSwo?: RecordSwo;
  readSwoCapabilities?: () => Promise<SwoCapabilities>;
  swoDisabled?: boolean;
  setup?: import('../engine/swoTarget').NativeSwoProfile;
  ramStart?: number;
  previewTarget?: PreviewSwoTarget;
  onSwoBytes?: (bytes: Uint8Array) => void;
}

export const RttTerminalView: React.FC<Props> = ({
  density,
  rttLogs,
  onSendRttCommand,
  onClearRttLogs,
  terminalChannel,
  onRttChannel,
  period,
  onPeriod,
  isHardwareAttached = false,
  rttAutoPoll = false,
  onToggleRttAutoPoll,
  showSwo = false,
  swoPackets = [],
  onClearSwo,
  recordSwo,
  readSwoCapabilities,
  swoDisabled = false,
  setup, ramStart,
  previewTarget,
  onSwoBytes,
}) => {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const [selection, setRttChannel] = useState<'ALL' | 'RTT0' | 'RTT1' | 'SWO' | 'SERIAL'>('ALL');
  const selectedRtt = terminalChannel === 1 ? 'RTT1' : 'RTT0';
  const rttChannel = !showSwo && selection === 'SWO' ? 'ALL' :
    selection === 'RTT0' || selection === 'RTT1' ? selectedRtt : selection;
  React.useEffect(() => {
    if (!showSwo && selection === 'SWO') setRttChannel('ALL');
  }, [showSwo, selection]);
  const history = React.useRef<string[]>([]);
  const historyIndex = React.useRef(0);
  const [rttSearch, setRttSearch] = useState('');
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [terminalMode, setTerminalMode] = useState(false);
  const terminal = terminalMode && rttChannel !== 'SWO' && rttChannel !== 'ALL';
  const [cmdInput, setCmdInput] = useState('');

  // Built-in Native OS (Tauri Rust serialport) & WebSerial UART console state
  const { t } = useI18n();
  const nativeSerialMode = isNativeSerialAvailable();
  const [nativePorts, setNativePorts] = useState<SerialPortDescriptor[]>([]);
  const [selectedNativePort, setSelectedNativePort] = useState<string>('');
  const [line, setLine] = useState(rawTermios);
  const supportsTermios = nativePorts.some(p => p.portName === selectedNativePort && p.supportsTermios);
  const [serialBaud, setSerialBaud] = useState<number>(115200);
  const [serialConnected, setSerialConnected] = useState<boolean>(false);
  const [swoSerialDecode, setSwoSerialDecode] = useState<boolean>(false);
  const swoSerialDecodeRef = React.useRef(false);
  React.useEffect(() => { swoSerialDecodeRef.current = swoSerialDecode; }, [swoSerialDecode]);
  const [serialLines, setSerialLines] = useState<Array<{ id: number; ts: string; text: string; terminalText?: string }>>([]);
  const nativeSerialRef = React.useRef<NativeSerialSession | null>(null);
  const serialPortRef = React.useRef<{
    close: () => Promise<void>;
    writable?: WritableStream<Uint8Array>;
  } | null>(null);
  const serialReaderRef = React.useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);

  const serialId = React.useRef(0);
  const serialWrites = React.useRef(Promise.resolve());
  const [writeError, setWriteError] = useState('');
  const receiveSerial = (chunk: Uint8Array, decoder: TextDecoder) => {
    if (swoSerialDecodeRef.current) onSwoBytes?.(chunk);
    const terminalText = decoder.decode(chunk, { stream: true });
    if (!terminalText) return;
    const ts = new Date().toTimeString().slice(0, 8);
    const entry = { id: ++serialId.current, ts, text: terminalText.replace(/\r?\n$/, ''), terminalText };
    setSerialLines(prev => [...prev.slice(-180), entry]);
  };
  const sendSerial = (text: string) => {
    const native = nativeSerialRef.current;
    const port = serialPortRef.current;
    const data = new TextEncoder().encode(text);
    // A WebSerial stream permits only one writer at a time.
    serialWrites.current = serialWrites.current.then(async () => {
      if (native && native === nativeSerialRef.current) await native.write(data);
      else if (port?.writable && port === serialPortRef.current) {
        const writer = port.writable.getWriter();
        try { await writer.write(data); } finally { writer.releaseLock(); }
      }
    }).catch(err => setWriteError(String(err)));
  };

  const refreshNativePorts = React.useCallback(async () => {
    if (!nativeSerialMode) return;
    try {
      const list = await listNativeSerialPorts();
      setNativePorts(list);
      setSelectedNativePort((prev) =>
        list.some((p) => p.portName === prev) ? prev : (list[0]?.portName ?? '')
      );
    } catch {
      // ignore port scan errors
    }
  }, [nativeSerialMode]);

  React.useEffect(() => {
    if (rttChannel === 'SERIAL' && nativeSerialMode) {
      void refreshNativePorts();
    }
  }, [rttChannel, nativeSerialMode, refreshNativePorts]);

  React.useEffect(() => {
    return () => {
      void nativeSerialRef.current?.close();
      const port = serialPortRef.current;
      const reader = serialReaderRef.current;
      serialPortRef.current = null;
      void (async () => {
        await reader?.cancel().catch(() => {});
        await port?.close().catch(() => {});
      })();
    };
  }, []);

  const handleToggleWebSerial = async () => {
    setWriteError('');
    if (serialConnected) {
      if (nativeSerialRef.current) {
        await nativeSerialRef.current.close();
        nativeSerialRef.current = null;
      }
      try {
        await serialReaderRef.current?.cancel();
      } catch {
        // ignore
      }
      try {
        await serialPortRef.current?.close();
      } catch {
        // ignore
      }
      serialReaderRef.current = null;
      serialPortRef.current = null;
      setSerialConnected(false);
      return;
    }

    if (nativeSerialMode) {
      if (!selectedNativePort) {
        setWriteError(t('serial.noPorts'));
        setSerialLines((prev) => [
          ...prev.slice(-150),
          {
            id: Date.now(),
            ts: new Date().toTimeString().slice(0, 8),
            text: tr('[Native UART] 请先选择一个可用系统串口（点击刷新按钮重新枚举）。'),
          },
        ]);
        return;
      }
      try {
        const sess = new NativeSerialSession();
        const decoder = new TextDecoder();
        const summary = await sess.open(
          selectedNativePort,
          serialBaud,
          chunk => receiveSerial(chunk, decoder),
          () => setSerialConnected(false),
          supportsTermios ? line : undefined,
        );
        nativeSerialRef.current = sess;
        setSerialConnected(true);
        setSerialLines((prev) => [
          ...prev.slice(-150),
          {
            id: Date.now(),
            ts: new Date().toTimeString().slice(0, 8),
            text: `[Native UART] ${tr('已连接')} ${summary}`,
          },
        ]);
      } catch (err) {
        setWriteError(String(err));
        setSerialLines((prev) => [
          ...prev.slice(-150),
          {
            id: Date.now(),
            ts: new Date().toTimeString().slice(0, 8),
            text: `[Native UART] ${tr('打开失败')}: ${err instanceof Error ? err.message : String(err)}`,
          },
        ]);
      }
      return;
    }

    const nav = navigator as Navigator & {
      serial?: {
        requestPort: () => Promise<{
          open: (opts: { baudRate: number }) => Promise<void>;
          close: () => Promise<void>;
          readable?: ReadableStream<Uint8Array>;
          writable?: WritableStream<Uint8Array>;
        }>;
      };
    };
    if (!nav.serial) {
      setWriteError(tr('[WebSerial] 当前浏览器不支持 WebSerial API，请使用 Chrome / Edge 打开。'));
      setSerialLines((prev) => [
        ...prev.slice(-150),
        {
          id: Date.now(),
          ts: new Date().toTimeString().slice(0, 8),
          text: tr('[WebSerial] 当前浏览器不支持 WebSerial API，请使用 Chrome / Edge 打开。'),
        },
      ]);
      return;
    }

    try {
      const port = await nav.serial.requestPort();
      await port.open({ baudRate: serialBaud });
      serialPortRef.current = port;
      setSerialConnected(true);
      setSerialLines((prev) => [
        ...prev.slice(-150),
        {
          id: Date.now(),
          ts: new Date().toTimeString().slice(0, 8),
          text: `[WebSerial] ${tr('已连接串口')} @ ${serialBaud} bps`,
        },
      ]);

      if (port.readable) {
        const reader = port.readable.getReader();
        serialReaderRef.current = reader;
        const decoder = new TextDecoder();
        void (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value?.byteLength) receiveSerial(value, decoder);
            }
          } catch {
            // port closed
          } finally {
            reader.releaseLock();
            setSerialConnected(false);
          }
        })();
      }
    } catch (err) {
      setWriteError(String(err));
      setSerialLines((prev) => [
        ...prev.slice(-150),
        {
          id: Date.now(),
          ts: new Date().toTimeString().slice(0, 8),
          text: `[WebSerial] ${tr('打开失败')}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    }
  };

  const filteredRttLogs = useMemo(() => {
    const q = rttSearch.trim().toLowerCase();
    return rttLogs.filter((entry) => {
      if (rttChannel !== 'ALL' && entry.channel !== rttChannel) return false;
      if (!q) return true;
      return entry.message.toLowerCase().includes(q) || entry.level.toLowerCase().includes(q);
    });
  }, [rttLogs, rttChannel, rttSearch]);

  const rttMode = rttChannel === 'ALL' || rttChannel === 'RTT0' || rttChannel === 'RTT1';
  const canPoll = isHardwareAttached && !!onToggleRttAutoPoll;
  const polling = canPoll && rttAutoPoll;
  const canSendRtt = isHardwareAttached && !!onSendRttCommand;
  const handleSendCmd = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = cmdInput.trim();
    if (!trimmed) return;
    if (rttChannel === 'SERIAL' && serialConnected) {
      sendSerial(trimmed + '\r\n');
      setSerialLines((prev) => [
        ...prev.slice(-180),
        { id: Date.now(), ts: new Date().toTimeString().slice(0, 8), text: `> ${trimmed}` },
      ]);
      setCmdInput('');
      return;
    }
    if (!canSendRtt || !rttMode) return;
    history.current = [...history.current.slice(-49), trimmed];
    historyIndex.current = history.current.length;
    onSendRttCommand(trimmed, terminalChannel);
    setCmdInput('');
  };

  const handleExportRtt = () => {
    const text =
      rttChannel === 'SWO'
        ? swoPackets.map((p) => `[${p.timestampMs}ms] [ITM:${p.port}] ${p.text}`).join('\n')
        : rttChannel === 'SERIAL'
          ? serialLines.map((l) => `[${l.ts}] ${l.text}`).join('\n')
          : filteredRttLogs
              .map((l) => `[${l.timestampMs}ms] [${l.channel}] [${l.level}] ${l.message}`)
              .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-insight-${rttChannel.toLowerCase()}-${Date.now()}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const metadataColumns = (showTimestamps ? 1 : 0) + (rttChannel === 'SERIAL' ? 0 : rttChannel === 'SWO' ? 1 : 2);
  const columns = metadataColumns ? `repeat(${metadataColumns}, max-content) ` : '';
  return (
    <section className="min-w-0 w-full h-full flex-1 bg-oz-panel flex flex-col min-h-0 overflow-auto @container/dock">
      <div
        className={`${
          isCompact ? 'h-8 px-2.5' : 'h-9 px-3'
        } bg-oz-surface border-b border-oz-border flex items-center justify-between gap-3 shrink-0 @max-[780px]/dock:h-auto @max-[780px]/dock:py-1`}
      >
        <div className="flex items-center gap-x-2 gap-y-1 overflow-x-auto @max-[780px]/dock:flex-wrap">
          <div className="flex items-center gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border shrink-0">
            {(['ALL', 'RTT0', 'RTT1', 'SWO', 'SERIAL'] as const).filter(ch=>showSwo || ch !== 'SWO').map((ch) => (
              <TextButton
                key={ch}
                type="button"
                onClick={() => {
                  setRttChannel(ch);
                  setWriteError('');
                  if (ch === 'ALL' || ch === 'SWO') setTerminalMode(false);
                  if (ch === 'RTT0' || ch === 'RTT1') onRttChannel(ch === 'RTT1' ? 1 : 0);
                }}
                className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                  rttChannel === ch
                    ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                    : 'text-oz-faint hover:text-oz-secondary'
                }`}
              >
                {ch}
              </TextButton>
            ))}
          </div>
          {rttChannel !== 'SWO' && (
            <TextButton
              type="button"
              aria-pressed={terminal}
              onClick={() => {
                if (rttChannel === 'ALL') setRttChannel(selectedRtt);
                setTerminalMode(!terminal);
              }}
              className={`px-2 py-0.5 text-[11px] rounded border cursor-pointer whitespace-nowrap shrink-0 ${
                terminal ? 'border-oz-accent-border text-oz-accent-text bg-oz-accent-soft'
                  : 'border-oz-border text-oz-muted hover:text-oz-text'
              }`}
            >
              {tr('终端模式')}
            </TextButton>
          )}
          {rttChannel === 'SERIAL' ? (
            <div className="flex items-center gap-1.5 shrink-0">
              {nativeSerialMode && (
                <>
                  <Select
                    size="xs"
                    aria-label={tr('选择原生串口')}
                    value={selectedNativePort}
                    onChange={(e) => setSelectedNativePort(e.target.value)}
                    disabled={serialConnected}
                    className="w-[160px]"
                  >
                    {nativePorts.length === 0 ? (
                      <option value="">{t('serial.noPorts')}</option>
                    ) : (
                      nativePorts.map((p) => (
                        <option key={p.portName} value={p.portName}>
                          {p.label}
                        </option>
                      ))
                    )}
                  </Select>
                  <IconButton
                    size="xs"
                    variant="secondary"
                    disabled={serialConnected}
                    title={t('serial.refresh')}
                    onClick={() => void refreshNativePorts()}
                  >
                    <RefreshCw className="w-3 h-3 text-oz-muted" />
                  </IconButton>
                </>
              )}
              <Select
                size="xs"
                aria-label={tr('串口波特率')}
                value={serialBaud}
                onChange={(e) => setSerialBaud(Number(e.target.value))}
                disabled={serialConnected}
              >
                <option value={115200}>115200</option>
                <option value={460800}>460800</option>
                <option value={921600}>921600</option>
                <option value={2000000}>2000000</option>
              </Select>
              {showSwo && onSwoBytes && (
                <TextButton
                  type="button"
                  aria-pressed={swoSerialDecode}
                  title={tr('将串口字节按 SWO/ITM 帧解码到 SWO 视图（SWO 引脚经串口桥接收时开启）')}
                  onClick={() => setSwoSerialDecode((v) => !v)}
                  className={`h-6 px-2 text-[10px] font-mono rounded border cursor-pointer whitespace-nowrap ${
                    swoSerialDecode
                      ? 'border-oz-success-border text-oz-success-text bg-oz-success-soft'
                      : 'border-oz-border text-oz-muted hover:text-oz-text'
                  }`}
                >
                  <StableLabel labels={[tr('SWO 解码'), tr('SWO 解码: 开')]} index={swoSerialDecode ? 1 : 0} />
                </TextButton>
              )}
              <TextButton
                type="button"
                onClick={() => void handleToggleWebSerial()}
                className={`h-6 px-2 text-[10px] font-mono rounded border cursor-pointer whitespace-nowrap ${
                  serialConnected
                    ? 'border-oz-danger-border text-oz-danger-text bg-oz-danger-soft'
                    : 'border-oz-success-border text-oz-success-text bg-oz-success-soft'
                }`}
              >
                <StableLabel
                  labels={[nativeSerialMode ? t('serial.nativeConnect') : t('serial.webConnect'), t('serial.disconnect')]}
                  index={serialConnected ? 1 : 0}
                />
              </TextButton>
            </div>
          ) : (
            <div className={`relative shrink-0 ${terminal ? 'invisible' : ''}`}>
              <Search className="w-3 h-3 text-oz-faint absolute left-2 top-1/2 -translate-y-1/2" />
              <Input
                size="xs"
                type="text"
                disabled={terminal}
                value={rttSearch}
                onChange={(e) => setRttSearch(e.target.value)}
                placeholder={tr('过滤日志...')}
                className="w-28 h-6 pl-6! pr-2 text-xs bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
              />
            </div>
          )}
          {rttMode && (
            <Select
              size="xs"
              aria-label={tr('RTT 轮询周期')}
              disabled={!canPoll}
              value={period}
              onChange={(e) => onPeriod(+e.target.value)}
            >
              {rttPollPeriods.map((v) => (
                <option key={v} value={v}>
                  {v} ms
                </option>
              ))}
            </Select>
          )}
          {rttMode && (
            <TextButton
              type="button"
              onClick={onToggleRttAutoPoll}
              disabled={!canPoll}
              aria-pressed={polling}
              title={tr('定时 经由 ProbeX V2.0 拉取 RTT 上行环形缓冲')}
              className={`px-2 py-0.5 text-[11px] font-mono rounded border disabled:opacity-45 whitespace-nowrap shrink-0 ${
                polling
                  ? 'border-oz-success-border text-oz-success-text bg-oz-success-soft'
                  : 'border-oz-border text-oz-muted hover:text-oz-text'
              }`}
            >
              <StableLabel labels={[tr('自动轮询'), tr('自动轮询: 开')]} index={polling ? 1 : 0} />
            </TextButton>
          )}
          <TextButton
            type="button"
            disabled={terminal}
            aria-pressed={showTimestamps}
            onClick={() => setShowTimestamps((v) => !v)}
            className={`px-2 py-0.5 text-[11px] rounded border cursor-pointer whitespace-nowrap shrink-0 disabled:invisible ${
              showTimestamps
                ? 'border-oz-accent-border text-oz-accent-text bg-oz-accent-soft'
                : 'border-oz-border text-oz-muted'
            }`}
          >
            {tr('时间戳')}
          </TextButton>
          <TextButton
            type="button"
            onClick={handleExportRtt}
            title={tr('导出日志')}
            className="p-1 text-oz-muted hover:text-oz-text rounded cursor-pointer shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
          </TextButton>
          <TextButton
            type="button"
            onClick={() => {
              if (rttChannel === 'SWO') onClearSwo?.();
              else if (rttChannel === 'SERIAL') setSerialLines([]);
              else onClearRttLogs();
            }}
            title={tr('清空日志')}
            className="p-1 text-oz-muted hover:text-oz-danger-text rounded cursor-pointer shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </TextButton>
        </div>
      </div>
      {rttChannel === 'SWO' && recordSwo && readSwoCapabilities && (
        <SwoRecorder setup={setup} ramStart={ramStart} readCapabilities={readSwoCapabilities} record={recordSwo} previewTarget={previewTarget}
          disabled={!isHardwareAttached || serialConnected || swoDisabled} />
      )}
      {rttChannel === 'SERIAL' && supportsTermios && (
        <fieldset disabled={serialConnected} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1 text-[11px] font-mono border-b border-oz-border">
          <span>termios</span>
          {(['canonical', 'echo', 'icrnl', 'onlcr', 'isig', 'xonXoff'] as const).map(key => (
            <label key={key} className="inline-flex gap-1 items-center">
              <input type="checkbox" checked={line[key]}
                onChange={e => setLine({ ...line, [key]: e.target.checked })} />
              {key === 'canonical' ? 'ICANON' : key === 'xonXoff' ? 'IXON/IXOFF' : key.toUpperCase()}
            </label>
          ))}
          <TextButton type="button" onClick={() => setLine(rawTermios)}>Raw</TextButton>
        </fieldset>
      )}
      <div className="flex-1 flex flex-col min-h-16 bg-oz-code-bg">
        {terminal && writeError && rttChannel === 'SERIAL' && <div role="alert" className="text-oz-danger-text">{writeError}</div>}
        {terminal ? (
          <React.Suspense fallback={null}>
            <TerminalScreen
              key={rttChannel}
              chunks={rttChannel === 'SERIAL' ? serialLines : rttLogs.filter(entry => entry.channel === rttChannel)}
              onInput={rttChannel === 'SERIAL'
                ? serialConnected ? sendSerial : undefined
                : canSendRtt ? data => onSendRttCommand(data, terminalChannel, true) : undefined}
            />
          </React.Suspense>
        ) : <div
          data-terminal-log=""
          className={`flex-1 min-h-0 overflow-auto grid content-start items-start gap-x-2 font-mono ${
            isCompact ? 'px-2.5 py-1 text-[11px] leading-[17px] gap-y-0.5' : 'px-3 py-2 text-xs leading-5 gap-y-1'
          }`}
          style={{ gridTemplateColumns: columns + 'minmax(8ch, 1fr)' }}
        >
          {rttChannel === 'SWO' ? (
            swoPackets.length === 0 ? (
              <div className="col-span-full text-oz-faint">
                {tr(
                  '暂无 SWO / ITM 跟踪输出。可在 ProbeX 协议台运行 SWO 初始化脚本，或通过 ARM Semihosting (BKPT 0xAB) 输出日志。'
                )}
              </div>
            ) : (
              swoPackets.map((pkt) => (
                <div key={pkt.id} data-log-row="" className="contents">
                  {showTimestamps && <LogTime ms={pkt.timestampMs} />}
                  <span className="text-oz-accent-text whitespace-nowrap font-semibold">
                    {pkt.kind === 'semihost' ? 'SEMI' : `ITM:${pkt.port}`}
                  </span>
                  <span className="min-w-0 text-oz-text whitespace-pre-wrap break-all">{pkt.text}</span>
                </div>
              ))
            )
          ) : rttChannel === 'SERIAL' ? (
            serialLines.length === 0 ? (
              <div className="col-span-full text-oz-faint">
                {tr(
                  '点击右上角「打开 WebSerial 串口」直连板载 CDC/USB-TTL 串口（支持实时收发与波特率切换）。'
                )}
              </div>
            ) : (
              serialLines.map((line) => (
                <div key={line.id} data-log-row="" className="contents">
                  {showTimestamps && (
                    <span className="text-oz-faint whitespace-nowrap tabular-nums">{line.ts}</span>
                  )}
                  <span className="min-w-0 text-oz-text whitespace-pre-wrap break-all">{line.text}</span>
                </div>
              ))
            )
          ) : filteredRttLogs.length === 0 ? (
            <div className="col-span-full text-oz-faint">{tr('暂无日志输出。输入 help 查看交互式 RTT 指令。')}</div>
          ) : (
            filteredRttLogs.map((entry) => (
              <div key={entry.id} data-log-row="" className="contents">
                {showTimestamps && <LogTime ms={entry.timestampMs} />}
                <span className="text-oz-muted whitespace-nowrap">{entry.channel}</span>
                <span
                  className={`whitespace-nowrap font-semibold ${
                    entry.level === 'ERR'
                      ? 'text-oz-danger-text'
                      : entry.level === 'WARN'
                        ? 'text-oz-warning-text'
                        : entry.level === 'CMD'
                          ? 'text-oz-accent-text'
                          : 'text-oz-success-text'
                  }`}
                >
                  {entry.level}
                </span>
                <span className="min-w-0 text-oz-text whitespace-pre-wrap break-all">{entry.message}</span>
              </div>
            ))
          )}
        </div>}

        {!terminal && (rttChannel === 'SERIAL' || rttMode) && <form
          onSubmit={handleSendCmd}
          className={`${
            isCompact ? 'h-8 px-2.5' : 'h-9 px-3'
          } border-t border-oz-border bg-oz-panel flex items-center gap-2 shrink-0`}
        >
          <span className="text-[11px] font-mono text-oz-accent-text shrink-0">
            {rttChannel === 'SERIAL' ? 'UART >' : selectedRtt + ' >'}
          </span>
          <Input
            size="xs"
            type="text"
            aria-label={tr('RTT 命令')}
            disabled={rttMode && !canSendRtt}
            onKeyDown={(e) => {
              if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
              e.preventDefault();
              historyIndex.current = Math.max(
                0,
                Math.min(history.current.length, historyIndex.current + (e.key === 'ArrowUp' ? -1 : 1))
              );
              setCmdInput(history.current[historyIndex.current] ?? '');
            }}
            value={cmdInput}
            onChange={(e) => setCmdInput(e.target.value)}
            placeholder={
              rttChannel === 'SERIAL'
                ? tr('通过 WebSerial 向目标板发送文本指令 (自动追加 CRLF)...')
                : tr('输入目标命令，Enter 发送，↑ ↓ 浏览历史')
            }
            className={`min-w-0 flex-1 ${
              isCompact ? 'h-6 text-[11px]' : 'h-7 text-xs'
            } px-2 font-mono bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded`}
          />
          <TextButton
            type="submit"
            disabled={rttMode && !canSendRtt}
            className={`${
              isCompact ? 'h-6 px-2.5 text-[11px]' : 'h-7 px-3 text-xs'
            } shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 font-medium bg-oz-elevated hover:bg-oz-hover text-oz-text border border-oz-border-strong rounded disabled:opacity-45`}
          >
            <Send className="w-3 h-3" />
            {tr('发送')}
          </TextButton>
        </form>}
      </div>
    </section>
  );
};
