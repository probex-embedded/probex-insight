// SPDX-License-Identifier: BSD-3-Clause
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TauriInternalsLike } from '../engine/probeTypes';
import { useWorkspaceText } from '../i18n';
import { useSessionStore } from '../stores';
import { Button } from '../ui';

type Phase = 'idle' | 'checking' | 'disabled' | 'current' | 'available' | 'downloading' | 'ready' | 'installing';

export function useDesktopUpdates(desktop: boolean) {
  const tr = useWorkspaceText();
  const [phase, setPhase] = useState<Phase>('idle');
  const [updateVersion, setVersion] = useState<string>();
  const [error, setError] = useState('');
  const busy = useRef(false);
  const connected = useSessionStore(s => s.isFlashing || !!s.probexSession ||
    s.probe.status === 'connecting' || s.gdbServerStatus.running);

  const run = useCallback(async (action: 'check' | 'download' | 'install') => {
    const host = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
    if (!desktop || !host?.invoke || busy.current) return;
    busy.current = true;
    setError('');
    try {
      if (action === 'check') {
        setPhase('checking');
        const release = await host.invoke<{ enabled: boolean; version: string | null }>('check_update');
        setVersion(release.version ?? undefined);
        setPhase(!release.enabled ? 'disabled' : release.version ? 'available' : 'current');
      } else if (action === 'download') {
        setPhase('downloading');
        await host.invoke('download_update');
        setPhase('ready');
      } else {
        setPhase('installing');
        await host.invoke('install_update');
      }
    } catch (err) {
      setError(String(err));
      setPhase(action === 'check' ? 'idle' : action === 'download' ? 'available' : 'ready');
    } finally {
      busy.current = false;
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop || updateVersion || phase === 'disabled') return;
    const timer = window.setInterval(() => void run('check'), 6 * 60 * 60 * 1000);
    const startup = window.setTimeout(() => void run('check'), 3000);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(timer);
    };
  }, [desktop, run, updateVersion, phase === 'disabled']);

  const updateControls = desktop && (
    <div className="mt-4 border-t border-oz-border pt-3 text-xs text-oz-muted" aria-live="polite">
      <div className="flex items-center gap-2 justify-between">
        {updateVersion && <span className="text-oz-accent-text">{tr('新版本')} v{updateVersion}</span>}
        {phase === 'disabled' && tr('此构建未配置更新签名公钥')}
        {phase === 'checking' && tr('正在检查更新…')}
        {phase === 'current' && tr('已是最新版本')}
        {(phase === 'idle' || phase === 'current') &&
          <Button onClick={() => void run('check')}>{tr('检查更新')}</Button>}
        {phase === 'available' &&
          <Button variant="primary" onClick={() => void run('download')}>{tr('下载更新')}</Button>}
        {phase === 'downloading' && tr('正在下载并验证签名…')}
        {phase === 'ready' &&
          <Button variant="primary" disabled={connected} onClick={() => void run('install')}>{tr('安装并重启')}</Button>}
        {phase === 'installing' && tr('正在安装…')}
      </div>
      {phase === 'ready' && <p className="mt-2">{connected
        ? tr('请先停止 GDB 服务并断开探针连接') : tr('签名已验证，请保存工作后再安装')}</p>}
      {error && <p className="mt-2 break-all text-oz-danger-text">{tr('更新失败，请重试')} · {error}</p>}
    </div>
  );
  return { updateVersion, updateControls };
}
