// SPDX-License-Identifier: BSD-3-Clause
import { Investigation } from './Investigation';
import { pinRam, clearRamImages, useRamImages } from '../controllers/mcpRam';
import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, LoaderCircle, PlugZap, Square, X } from 'lucide-react';
import { configureMcp, mcpStats, type McpStats, useMcp } from '../controllers/mcpController';
import { useI18n } from '../i18n';
import { Badge, Button, Checkbox, Dialog, IconButton, TextButton } from '../ui';
export function McpSettings() {
  const zh = useI18n().locale === 'zh-CN';
  const { endpoint, control, configuring, hardware: runEnabled } = useMcp();
  const [investigate, setInvestigate] = useState(false);
  const [ram, setRam] = useState(false);
  const [record, setRecord] = useState(false);
  const images = useRamImages((s) => s.images);
  const [open, setOpen] = useState(false);
  const [hardware, setHardware] = useState(false);
  const [allow, setAllow] = useState(false);
  const [stats, setStats] = useState<McpStats[]>([]);
  const config = endpoint?.configs[0];
  useEffect(() => {
    if (!open || !endpoint) return;
    let current = true;
    const refresh = () =>
      void mcpStats()
        .then((data) => {
          if (current) setStats(data);
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
    refresh();
    const timer = setInterval(refresh, 1500);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open, endpoint]);
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [fallback, setFallback] = useState('');
  const dismiss = () => {
    setOpen(false);
    setError('');
    setCopied('');
    setFallback('');
  };
  const toggle = async () => {
    setError('');
    setFallback('');
    setCopied('');
    try {
      await configureMcp(
        endpoint ? null : allow,
        allow && hardware,
        ram && allow && images.length > 0,
        record,
      );
      setStats([]);
      setAllow(false);
      setHardware(false);
      setRam(false);
      setRecord(false);
    } catch (e) {
      setError(String(e));
    }
  };
  const copy = async (key: string, value: string) => {
    setFallback('');
    setCopied('');
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
    } catch {
      setFallback(value);
    }
  };
  return (
    <>
      <Button
        variant={endpoint ? 'accent' : 'secondary'}
        onClick={() => setOpen(true)}
        title={zh ? 'AI 调试设置' : 'AI debugging settings'}
      >
        <PlugZap className="size-3.5" /> MCP
        {endpoint && <span className="size-1.5 rounded-full bg-oz-success-text" />}
      </Button>
      {investigate && <Investigation zh={zh} close={() => setInvestigate(false)} />}
      {open && (
        <Dialog title={zh ? 'AI 调试 · MCP' : 'AI debugging · MCP'} onDismiss={dismiss}>
          <div className="space-y-3 leading-relaxed">
            <div className="flex items-center justify-between">
              <span className="font-mono">Streamable HTTP</span>
              <Badge tone={endpoint ? 'success' : 'neutral'}>
                {endpoint ? (zh ? '已启用' : 'Enabled') : zh ? '已关闭' : 'Off'}
              </Badge>
            </div>
            <TextButton
              onClick={() => {
                dismiss();
                setInvestigate(true);
              }}
            >
              {zh ? 'AI 调试调查' : 'AI Investigation'}
            </TextButton>
            {!endpoint ? (
              <>
                <p>
                  {zh
                    ? 'AI 可读取已加载的源码、符号及停机时的 RAM、变量、寄存器、调用栈和 RTOS 状态。工具栏下方显示操作目的和结果。'
                    : 'AI can read loaded source, symbols and halted RAM, variables, registers, frames and RTOS state. The toolbar shows goals and results.'}
                </p>
                <label className="flex items-center gap-2">
                  <Checkbox checked={allow} onChange={(e) => setAllow(e.target.checked)} />
                  {zh ? '允许本机 AI 单步' : 'Allow local stepping'}
                </label>
                <label className="flex items-center gap-2">
                  <Checkbox checked={record} onChange={(e) => setRecord(e.target.checked)} />
                  {zh
                    ? '在本机保存最近 512 次调查记录（含源码及内存摘要）'
                    : 'Save last 512 records locally including source and memory excerpts'}
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      try {
                        pinRam();
                        setError('');
                      } catch (e) {
                        setError(String(e));
                      }
                    }}
                  >
                    {zh ? '添加当前 RAM 镜像' : 'Add current RAM image'}
                  </Button>
                  {images.length > 0 && (
                    <TextButton
                      onClick={() => {
                        clearRamImages();
                        setRam(false);
                      }}
                    >
                      {zh ? '清空镜像' : 'Clear images'}
                    </TextButton>
                  )}
                </div>
                {images.map((i) => (
                  <div key={i.image} className="font-mono break-all">
                    {i.name} · {i.target} · {i.image.slice(0, 12)} · {i.sources.length} files
                  </div>
                ))}
                {allow && images.length > 0 && (
                  <label className="flex items-center gap-2">
                    <Checkbox checked={ram} onChange={(e) => setRam(e.target.checked)} />
                    {zh
                      ? '允许本机 AI 重新下载以上 RAM 镜像并重启'
                      : 'Allow local AI to reload listed RAM images and restart'}
                  </label>
                )}
                <p className="text-oz-muted">
                  {zh
                    ? '仅监听 127.0.0.1，局域网访问已禁用。'
                    : 'Listening on 127.0.0.1 only. LAN access is disabled.'}
                </p>
                {allow && (
                  <label className="flex items-center gap-2">
                    <Checkbox checked={hardware} onChange={(e) => setHardware(e.target.checked)} />
                    {zh
                      ? '允许已授权单步的入口运行到硬件断点或写观察点（事件监测最长 30 秒，健康监测最长 90 秒）'
                      : 'Allow stepping clients to run to a hardware breakpoint or write watchpoint (events up to 30 s, health up to 90 s)'}
                  </label>
                )}
                {allow && (
                  <p className="text-oz-warning-text">
                    {zh
                      ? '单步会实际运行固件，可能改变外设状态。'
                      : 'Stepping executes firmware and can change peripheral state.'}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="font-mono break-all">{config!.url}</p>
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge tone={control ? 'warning' : 'neutral'}>
                    {control
                      ? runEnabled
                        ? zh
                          ? '单步与硬件运行'
                          : 'Step and hardware run'
                        : zh
                          ? '已授权单步'
                          : 'Stepping authorized'
                      : zh
                        ? '只读调试'
                        : 'Read only'}
                  </Badge>
                  <span>
                    {zh ? '请求' : 'Requests'} {stats[0]?.requests ?? 0}
                  </span>
                  <span>
                    {zh ? '已拒绝' : 'Denied'} {stats[0]?.denied ?? 0}
                  </span>
                  <span>
                    {zh ? '最近来源' : 'Last peer'} {stats[0]?.peer ?? '—'}
                  </span>
                </div>
                <p>
                  {zh
                    ? '在可信的 MCP 客户端中添加此服务。配置含本次访问令牌，请勿分享。关闭服务后令牌失效。'
                    : 'Add this server in a trusted MCP client. The configuration contains a private token that expires when you stop the service.'}
                </p>
                <div className="flex gap-2 flex-wrap">
                  {([
                    [
                      zh ? '复制配置' : 'Copy JSON',
                      JSON.stringify({ mcpServers: { insight: { type: 'http', ...config } } }, null, 2),
                    ],
                    [zh ? '复制地址' : 'Copy URL', config!.url],
                    [zh ? '复制令牌' : 'Copy token', config!.headers.Authorization.slice(7)],
                  ] as const).map(([key, value]) => (
                    <Button size="xs" key={key} onClick={() => void copy(key, value)}>
                      {copied === key ? <Check className="size-3" /> : <Copy className="size-3" />}
                      {key}
                    </Button>
                  ))}
                </div>
                {fallback && (
                  <pre className="whitespace-pre-wrap break-all select-text text-[11px]">{fallback}</pre>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="text-oz-danger-text break-all">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={dismiss}>
                {zh ? '完成' : 'Done'}
              </Button>
              <Button
                variant={endpoint ? 'danger' : 'primary'}
                disabled={configuring}
                onClick={() => void toggle()}
              >
                {endpoint ? (zh ? '关闭服务' : 'Stop service') : zh ? '开启本机服务' : 'Start local service'}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
export function McpActivity() {
  const { cancelRun, endpoint, history, control, configuring, hardware } = useMcp();
  const zh = useI18n().locale === 'zh-CN';
  const [expanded, setExpanded] = useState(false);
  if (!endpoint) return null;
  const toggle = zh ? '调试时间线' : 'Debug timeline';
  return (
    <section className="relative shrink-0 bg-oz-panel border-b border-oz-border text-xs" aria-label="MCP">
      <div className="flex items-center gap-3 h-8 px-3">
        <Badge tone={control ? 'warning' : 'accent'}>
          {control
            ? hardware
              ? zh
                ? 'AI · 可运行'
                : 'AI · Run'
              : zh
                ? 'AI · 可单步'
                : 'AI · Step'
            : zh
              ? 'AI · 只读'
              : 'AI · Read only'}
        </Badge>
        {cancelRun && <TextButton onClick={cancelRun}>{zh ? '取消运行' : 'Cancel run'}</TextButton>}
        <TextButton
          title={toggle}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="flex flex-1 items-center gap-3 min-w-0"
        >
          <span className="flex flex-1 min-w-0 items-center gap-3" aria-live="polite">
            {history[0] ? (
              <ActivityRow row={history[0]} />
            ) : zh ? (
              '等待 MCP 客户端操作'
            ) : (
              'Waiting for MCP commands'
            )}
          </span>
          <span className="shrink-0 text-oz-muted">
            {toggle} · {history.length}
          </span>
          {expanded ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
        </TextButton>
        <IconButton
          size="xs"
          variant="ghost"
          disabled={configuring}
          title={zh ? '关闭 MCP 服务' : 'Stop MCP service'}
          onClick={() => void configureMcp(null)}
        >
          <Square className="size-3" />
        </IconButton>
      </div>
      {expanded && history.length > 0 && (
        <ol
          aria-label={toggle}
          className="absolute z-30 right-0 top-full w-full max-w-xl max-h-[48vh] overflow-y-auto bg-oz-panel border border-oz-border rounded-b shadow-lg px-4 py-2"
        >
          {history.map((row) => (
            <li
              key={row.id}
              className="relative ml-1 pl-4 pb-3 border-l border-oz-border last:pb-1 text-left [overflow-wrap:anywhere]"
            >
              <span
                className="absolute -left-1 top-1 size-2 rounded-full bg-oz-panel border-2 border-current"
                style={{
                  color: row.failed
                    ? 'var(--color-oz-danger-text)'
                    : row.report
                      ? 'var(--color-oz-accent-text)'
                      : 'var(--color-oz-success-text)',
                }}
              />
              <div className="flex flex-wrap items-baseline gap-x-2 text-oz-muted">
                <time className="font-mono">{new Date(row.started).toTimeString().slice(0, 8)}</time>
                <span className="font-medium text-oz-accent-text">
                  {row.report ? (zh ? '客户端结论' : 'Client finding') : row.action}
                </span>
                <span>{row.peer}</span>
                <span className="ml-auto font-mono">
                  {row.elapsed === undefined ? '…' : row.elapsed + ' ms'}
                </span>
              </div>
              <div className="mt-0.5 font-medium">{row.purpose}</div>
              <div
                className={
                  row.failed
                    ? 'text-oz-danger-text'
                    : row.report
                      ? 'text-oz-accent-text'
                      : 'text-oz-secondary'
                }
              >
                {row.result}
              </div>
              {row.evidence && <div className="mt-1 font-mono text-oz-muted">{row.evidence}</div>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
function ActivityRow({ row }: { row: ReturnType<typeof useMcp.getState>['history'][number] }) {
  const Icon = !row.result ? LoaderCircle : row.failed ? X : Check;
  const tone = !row.result
    ? 'animate-spin text-oz-accent-text'
    : row.failed
      ? 'text-oz-danger-text'
      : 'text-oz-success-text';
  return (
    <>
      <Icon className={'size-3.5 shrink-0 ' + tone} />
      <span className="text-oz-muted font-mono">{row.peer}</span>
      <span className="truncate text-left flex-1" title={row.purpose}>
        {row.purpose}
      </span>
      <span className="font-mono text-oz-accent-text max-w-[25%] truncate">{row.action}</span>
      <span className="text-oz-secondary max-w-[42%] truncate" title={row.result}>
        {row.result}
      </span>
    </>
  );
}
