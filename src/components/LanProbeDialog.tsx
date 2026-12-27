// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useRef, useState } from 'react';
import { Network, Radar, Square } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  getLanScanStatus,
  listLanInterfaces,
  registerTcpEndpoint,
  mergeLanProbes,
  startLanScan,
  stopLanScan,
  type LanInterface,
  type LanScanStatus,
} from '../services/lanDiscovery';
import { selectProbeSerial } from '../controllers';
import { useSessionStore } from '../stores';
import { Button, Dialog, Input, Select, StableLabel } from '../ui';

const EMPTY_SCAN: LanScanStatus = {
  scanning: false,
  done: 0,
  total: 0,
  limited: false,
  stopped: false,
  error: null,
  found: [],
};

export const LanProbeDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [endpointInput, setEndpointInput] = useState('');
  const [interfaces, setInterfaces] = useState<LanInterface[]>([]);
  const [selectedIf, setSelectedIf] = useState('all');
  const [scan, setScan] = useState<LanScanStatus>(EMPTY_SCAN);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const registration = useRef<AbortController | null>(null);
  const scanRequested = useRef(false);

  useEffect(() => {
    let active = true;
    void listLanInterfaces()
      .then((list) => {
        if (active) setInterfaces(list);
      })
      .catch((err) => {
        if (active) setError(String(err));
      });
    void getLanScanStatus()
      .then((status) => {
        if (active && !scanRequested.current) setScan(status);
      })
      .catch(() => {});
    return () => {
      active = false;
      registration.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!scan.scanning) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void getLanScanStatus()
        .then((next) => {
          if (active) setScan(next);
        })
        .catch((err) => {
          if (active) {
            setError(String(err));
            setScan({ ...scan, scanning: false, stopped: true });
          }
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [scan]);

  const dismiss = () => {
    registration.current?.abort();
    if (scan.scanning) void stopLanScan().catch(() => {});
    onClose();
  };

  const attachEndpoint = async (raw: string) => {
    if (registration.current) return;
    const request = new AbortController();
    registration.current = request;
    setBusy(true);
    setError(null);
    try {
      const info = await registerTcpEndpoint(raw, request.signal);
      if (request.signal.aborted) return;
      if (!info) {
        setError(zh ? '探针正在使用中，请等待当前会话结束。' : 'Probe in use. Wait for the current session to end.');
        return;
      }
      const state = useSessionStore.getState();
      state.setDiscoveredProbes(mergeLanProbes(state.discoveredProbes));
      await selectProbeSerial(info.serialNumber);
      if (request.signal.aborted) return;
      if (useSessionStore.getState().selectedProbeSerial !== info.serialNumber) {
        setError(zh ? '当前会话无法切换探针。' : 'Cannot switch probes in the current session.');
        return;
      }
      dismiss();
    } catch (err) {
      if (!request.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      registration.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!endpointInput.trim()) return;
    void attachEndpoint(endpointInput.trim());
  };

  const handleStartScan = async () => {
    scanRequested.current = true;
    setScan({ ...EMPTY_SCAN, scanning: true });
    setBusy(true);
    setError(null);
    try {
      const next = await startLanScan(selectedIf);
      setScan(next);
    } catch (err) {
      setScan(EMPTY_SCAN);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStopScan = () => {
    void stopLanScan().catch((err) => setError(String(err)));
  };

  const pct = scan.total > 0 ? Math.min(100, Math.round((scan.done / scan.total) * 100)) : 0;

  // Let progress and results grow downwards without recentering the scan button.
  return (
    <Dialog
      title={zh ? '局域网 / TCP 探针' : 'LAN / TCP Probes'}
      onDismiss={dismiss}
      className="w-[460px] mt-[max(6vh,50vh-14rem)] max-h-[min(88vh,44vh+14rem)]!"
    >
      <div className="space-y-4">
        <form onSubmit={handleManualSubmit} className="space-y-1.5">
          <label className="text-[11px] font-medium text-oz-muted block">
            {zh ? '手动添加 TCP 地址（默认端口 7799）' : 'Manual TCP endpoint (default port 7799)'}
          </label>
          <div className="flex items-center gap-2">
            <Input
              value={endpointInput}
              onChange={(e) => setEndpointInput(e.target.value)}
              placeholder="192.168.11.30:7799"
              className="flex-1"
              disabled={busy}
            />
            <Button type="submit" size="sm" variant="accent" disabled={busy || !endpointInput.trim()}>
              <Network className="w-3.5 h-3.5" />
              {zh ? '添加并选择' : 'Add & Select'}
            </Button>
          </div>
        </form>

        <div className="border-t border-oz-border pt-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-oz-muted">
              {zh ? '扫描局域网 ProbeX 设备' : 'Scan LAN for ProbeX probes'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Select
              aria-label={zh ? '选择网卡' : 'Network interface'}
              value={selectedIf}
              onChange={(e) => setSelectedIf(e.target.value)}
              disabled={scan.scanning || busy}
              className="flex-1 min-w-0"
            >
              <option value="all">{zh ? '全部 IPv4 网卡' : 'All IPv4 interfaces'}</option>
              {interfaces.map((iface) => (
                <option key={iface.id} value={iface.id}>
                  {iface.label}{iface.isLargeNet ? ` → ${iface.scanCidr}` : ''}
                </option>
              ))}
            </Select>
            <Button
              size="sm"
              variant="secondary"
              disabled={!scan.scanning && busy}
              onClick={scan.scanning ? handleStopScan : () => void handleStartScan()}
            >
              {scan.scanning ? <Square className="size-3.5" /> : <Radar className="size-3.5" />}
              <StableLabel labels={zh ? ['扫描', '停止'] : ['Scan', 'Stop']} index={scan.scanning ? 1 : 0} />
            </Button>
          </div>

          {(scan.scanning || scan.total > 0) && (
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded bg-oz-canvas overflow-hidden">
                <div
                  className="h-full bg-oz-accent transition-all duration-150"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="text-[11px] text-oz-muted font-mono">
                {scan.done} / {scan.total} ({pct}%)
                {scan.scanning
                  ? zh ? ' · 扫描中…' : ' · Scanning…'
                  : scan.stopped
                  ? zh ? ' · 已停止' : ' · Stopped'
                  : zh ? ' · 完成' : ' · Done'}
              </div>
              {scan.limited && (
                <div className="text-[11px] text-oz-muted">
                  {zh ? '仅扫描了部分地址。未找到设备时可手动添加。' : 'Partial scan. You can add missing probes by address.'}
                </div>
              )}
            </div>
          )}

          {scan.found.length > 0 && (
            <div className="space-y-1.5 max-h-44 overflow-auto">
              {scan.found.map((probe) => (
                <div
                  key={probe.endpoint}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-oz-border bg-oz-canvas"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-oz-text truncate">{probe.product}</div>
                    <div className="font-mono text-[11px] text-oz-muted truncate">
                      {probe.address}
                      {probe.interfaceName ? ` · ${probe.interfaceName}` : ''}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="accent"
                    disabled={busy || probe.busy}
                    onClick={() => void attachEndpoint(probe.endpoint)}
                  >
                    {probe.busy ? (zh ? '占用中' : 'In use') : (zh ? '选择' : 'Select')}
                  </Button>
                </div>
              ))}
            </div>
          )}

          {!scan.scanning && scan.total > 0 && scan.found.length === 0 && !scan.stopped && (
            <div className="text-[11px] text-oz-muted">
              {zh ? '未发现监听 7799 端口的 ProbeX 设备。' : 'No ProbeX probes found on TCP port 7799.'}
            </div>
          )}
        </div>

        {(error || scan.error) && (
          <div className="text-[11px] text-oz-danger-text bg-oz-danger-soft border border-oz-danger/30 rounded px-2.5 py-1.5">
            {error || scan.error}
          </div>
        )}
      </div>
    </Dialog>
  );
};
