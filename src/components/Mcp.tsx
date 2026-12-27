// SPDX-License-Identifier: BSD-3-Clause
import { Investigation } from './Investigation';
import { pinRam, clearRamImages, useRamImages } from '../controllers/mcpRam';
import { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  LoaderCircle,
  PlugZap,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import {
  configureMcp,
  mcpStats,
  updateMcpPolicy,
  type McpStats,
  useMcp,
} from '../controllers/mcpController';
import {
  DEFAULT_MCP_PORT,
  generateMcpToken,
  loadMcpPrefs,
  saveMcpPrefs,
  type McpMode,
  type McpPrefs,
} from '../controllers/mcpState';
import { useI18n } from '../i18n';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  IconButton,
  Input,
  SegmentedControl,
  StableLabel,
  TextButton,
} from '../ui';

export function McpSettings() {
  const zh = useI18n().locale === 'zh-CN';
  const { endpoint, control, configuring } = useMcp();
  const [investigate, setInvestigate] = useState(false);
  const [prefs, setPrefs] = useState<McpPrefs>(() => loadMcpPrefs());
  const [portText, setPortText] = useState(() => String(loadMcpPrefs().port));
  const [showImages, setShowImages] = useState(false);
  const images = useRamImages((s) => s.images);
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<McpStats[]>([]);
  const config = endpoint?.configs[0];
  const activeMode: McpMode = endpoint ? (control ? 'full' : 'readonly') : prefs.mode;

  const updatePrefs = (patch: Partial<McpPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveMcpPrefs(next);
      return next;
    });
  };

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

  const handleModeChange = (mode: McpMode) => {
    updatePrefs({ mode });
    if (endpoint) {
      setError('');
      void updateMcpPolicy(mode === 'full').catch((e) => setError(String(e)));
    }
  };

  const handleRecordChange = (checked: boolean) => {
    updatePrefs({ record: checked });
    if (endpoint) {
      useMcp.setState({ record: checked });
    }
  };

  const handleAuthToggle = (checked: boolean) => {
    const token = checked && !prefs.token ? generateMcpToken() : prefs.token;
    updatePrefs({ requireAuth: checked, token });
  };

  const toggle = async () => {
    setError('');
    setFallback('');
    setCopied('');
    try {
      if (endpoint) {
        await configureMcp(null);
        setStats([]);
        return;
      }
      const parsedPort = portText.trim() === '' ? DEFAULT_MCP_PORT : Number(portText.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        setError(zh ? '端口需为 0–65535 的整数（0 表示自动分配）' : 'Port must be an integer in 0–65535 (0 for auto)');
        return;
      }
      const token = prefs.requireAuth ? prefs.token || generateMcpToken() : '';
      updatePrefs({ port: parsedPort, token });
      setPortText(String(parsedPort));
      const full = prefs.mode === 'full';
      await configureMcp(full, {
        hardware: full,
        ram: full,
        record: prefs.record,
        port: parsedPort,
        token: prefs.requireAuth ? token : undefined,
      });
      setStats([]);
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

  const clientJson = config
    ? JSON.stringify({ mcpServers: { insight: { type: 'http', ...config } } }, null, 2)
    : '';
  const bearerToken = config?.headers?.Authorization?.replace(/^Bearer\s+/i, '') ?? '';

  return (
    <>
      <Button
        variant={endpoint ? 'accent' : 'secondary'}
        className="relative"
        onClick={() => setOpen(true)}
        title={zh ? 'AI 调试设置' : 'AI debugging settings'}
      >
        <PlugZap className="size-3.5" /> MCP
        {endpoint && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-oz-success-text" />}
      </Button>
      {investigate && <Investigation zh={zh} close={() => setInvestigate(false)} />}
      {open && (
        <Dialog
          title={zh ? 'AI 调试 · MCP' : 'AI debugging · MCP'}
          onDismiss={dismiss}
          className="w-[430px] mt-[max(6vh,50vh-16rem)] max-h-[min(88vh,44vh+16rem)]!"
        >
          <div className="space-y-3 leading-relaxed text-xs">
            <div className="flex items-center justify-between">
              <span className="font-mono text-oz-secondary">Streamable HTTP · 127.0.0.1</span>
              <div className="flex items-center gap-2">
                <TextButton
                  onClick={() => {
                    dismiss();
                    setInvestigate(true);
                  }}
                >
                  {zh ? 'AI 调试调查' : 'AI Investigation'}
                </TextButton>
                <Badge tone={endpoint ? 'success' : 'neutral'}>
                  <StableLabel labels={zh ? ['已关闭', '运行中'] : ['Off', 'Running']} index={endpoint ? 1 : 0} />
                </Badge>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div>
                <div className="font-medium text-oz-text">{zh ? '权限模式' : 'Permission mode'}</div>
                <div className="text-oz-muted text-[11px]">
                  {activeMode === 'full'
                    ? zh
                      ? '可查看现场、单步、断点/写监测、暂停/继续/复位及重载 RAM ELF'
                      : 'Inspect, step, breakpoints/watchpoints, halt/resume/reset, and RAM reload'
                    : zh
                      ? '仅查看源码、符号、寄存器、变量、内存、调用栈和 RTOS 诊断'
                      : 'Read-only source, symbols, registers, variables, memory, stack and RTOS'}
                </div>
              </div>
              <SegmentedControl
                value={activeMode}
                onChange={handleModeChange}
                options={[
                  { id: 'full', label: zh ? '完整调试' : 'Full debug' },
                  { id: 'readonly', label: zh ? '只读观测' : 'Read only' },
                ]}
              />
            </div>

            {endpoint && (
              <p className="text-oz-muted text-[11px]">
                {zh
                  ? '切换模式后，若客户端仍显示旧工具，请刷新工具列表或重连。'
                  : 'After switching modes, refresh the client’s tools or reconnect if the old list is still shown.'}
              </p>
            )}

            {!endpoint ? (
              <>
                <div className="flex items-center justify-between gap-3">
                  <label className="text-oz-secondary" htmlFor="mcp-port-input">
                    {zh ? '本机端口（固定便于客户端免重配）' : 'Local port (fixed for stable client config)'}
                  </label>
                  <Input
                    id="mcp-port-input"
                    size="xs"
                    className="w-24 text-right"
                    value={portText}
                    onChange={(e) => setPortText(e.target.value)}
                    placeholder={String(DEFAULT_MCP_PORT)}
                  />
                </div>

                <label className="flex items-center gap-2">
                  <Checkbox checked={prefs.requireAuth} onChange={(e) => handleAuthToggle(e.target.checked)} />
                  <span>
                    {zh
                      ? '需要 Bearer 令牌（本机回环默认免鉴权，开启后自动持久化）'
                      : 'Require Bearer token (optional on localhost; persisted when enabled)'}
                  </span>
                </label>

                {prefs.requireAuth && (
                  <div className="flex items-center gap-2">
                    <Input
                      size="xs"
                      className="flex-1"
                      value={prefs.token}
                      onChange={(e) => updatePrefs({ token: e.target.value.trim() })}
                      placeholder={zh ? 'Bearer 令牌' : 'Bearer token'}
                    />
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => updatePrefs({ token: generateMcpToken() })}
                      title={zh ? '重新生成令牌' : 'Regenerate token'}
                    >
                      <RefreshCw className="size-3" />
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <>
                <p className="font-mono break-all select-text bg-oz-canvas px-2.5 py-1.5 rounded border border-oz-border">
                  {config!.url}
                </p>
                <div className="flex items-center gap-3 flex-wrap text-oz-secondary">
                  <span>
                    {zh ? '请求' : 'Requests'} <strong className="text-oz-text">{stats[0]?.requests ?? 0}</strong>
                  </span>
                  <span>
                    {zh ? '拒绝' : 'Denied'} <strong className="text-oz-text">{stats[0]?.denied ?? 0}</strong>
                  </span>
                  <span>
                    {zh ? '认证' : 'Auth'}{' '}
                    <strong className="text-oz-text">
                      {bearerToken ? 'Bearer' : zh ? '本机免令牌' : 'Loopback open'}
                    </strong>
                  </span>
                  <span className="text-oz-muted">
                    {zh ? '切换权限模式实时生效，无需重连客户端' : 'Mode changes apply live without reconnecting'}
                  </span>
                </div>
                <div className="flex gap-2 flex-wrap">
                  {(
                    [
                      [zh ? '复制配置' : 'Copy JSON', clientJson],
                      [zh ? '复制地址' : 'Copy URL', config!.url],
                      ...(bearerToken ? ([[zh ? '复制令牌' : 'Copy token', bearerToken]] as const) : []),
                    ] as const
                  ).map(([key, value]) => (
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

            <label className="flex items-center gap-2">
              <Checkbox checked={prefs.record} onChange={(e) => handleRecordChange(e.target.checked)} />
              <span>
                {zh
                  ? '保存最近 512 条 AI 调查记录到本地'
                  : 'Save last 512 AI investigation records locally'}
              </span>
            </label>

            <div className="border-t border-oz-border pt-2">
              <TextButton
                onClick={() => setShowImages((v) => !v)}
                className="flex items-center gap-1 text-oz-muted"
              >
                {showImages ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                {zh
                  ? `多 RAM 镜像切换（可选，已固定 ${images.length} 个）`
                  : `Multi-RAM image switching (optional, ${images.length} pinned)`}
              </TextButton>
              {showImages && (
                <div className="mt-2 space-y-2">
                  <p className="text-oz-muted text-[11px]">
                    {zh
                      ? '完整调试模式下可直接重载当前已打开的 RAM ELF；如需让 AI 在多个镜像间切换对比，可在此固定。'
                      : 'Full debug mode can reload the open RAM ELF directly. Pin extra images here only for A/B image switching.'}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="xs"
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
                      {zh ? '固定当前 RAM 镜像' : 'Pin current RAM image'}
                    </Button>
                    {images.length > 0 && (
                      <TextButton onClick={() => clearRamImages()}>
                        {zh ? '清空镜像' : 'Clear images'}
                      </TextButton>
                    )}
                  </div>
                  {images.map((i) => (
                    <div key={i.image} className="font-mono break-all text-[11px] text-oz-secondary">
                      {i.name} · {i.target} · {i.image.slice(0, 12)} · {i.sources.length} files
                    </div>
                  ))}
                </div>
              )}
            </div>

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
                <StableLabel labels={zh ? ['开启本机服务', '关闭服务'] : ['Start local service', 'Stop service']} index={endpoint ? 1 : 0} />
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

export function McpActivity() {
  const { cancelRun, endpoint, history, control, configuring } = useMcp();
  const zh = useI18n().locale === 'zh-CN';
  const [expanded, setExpanded] = useState(false);
  if (!endpoint) return null;
  const toggle = zh ? '调试时间线' : 'Debug timeline';
  const switchMode = () => {
    const next = !control;
    const prefs = loadMcpPrefs();
    saveMcpPrefs({ ...prefs, mode: next ? 'full' : 'readonly' });
    void updateMcpPolicy(next);
  };
  return (
    <section className="relative shrink-0 bg-oz-panel border-b border-oz-border text-xs" aria-label="MCP">
      <div className="flex items-center gap-3 h-8 px-3">
        <button
          type="button"
          onClick={switchMode}
          className="cursor-pointer"
          title={zh ? '点击即时切换「完整调试 / 只读」' : 'Click to toggle Full debug / Read only live'}
        >
          <Badge tone={control ? 'warning' : 'accent'}>
            <StableLabel labels={zh ? ['AI · 只读', 'AI · 完整调试'] : ['AI · Read only', 'AI · Full']} index={control ? 1 : 0} />
          </Badge>
        </button>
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
