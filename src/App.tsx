// SPDX-License-Identifier: BSD-3-Clause
import { importedCortexTarget, requiresCortexHalt } from './engine/cortexPackRegistry';
import { supportedTarget } from './engine/platform';
import { deviceCapabilities } from './engine/deviceCapabilities';
import { targetProfile } from './engine/targetProfile';
import { asyncCallback } from './engine/asyncCallback';
import { McpActivity } from './components/Mcp';
import {
    AlertTriangle,
    Download,
    FileCode2,
    History,
    Network,
    Plug,
    RefreshCw,
    Unplug,
    Upload,
    X,
} from 'lucide-react';
import React, { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionSettings } from './components/ConnectionSettings';
import { CortexQueryDialog } from './components/CortexQueryDialog';
import { DebugToolbar } from './components/DebugToolbar';
import { LanProbeDialog } from './components/LanProbeDialog';
import { StatusBar } from './components/StatusBar';
import { TopBar } from './components/TopBar';
import {
    buildCommandPaletteActions,
    connectProbeX,
    controlStep,
    disconnectProbeX,
    probeEntryBusy,
    releaseTransport,
    exitCrashDump,
    exportCrashDump,
    exportProfile,
    flashCurrentElf,
    haltTarget,
    importCrashDump,
    importProfile,
    jumpToAddress,
    loadElfFile,
    openWorkspaceFiles,
    requestWebUsbProbe,
    runProbeQuickAction,
    runTarget,
    scanProbes,
    selectProbeSerial,
    selectSourceFile,
    useWorkbenchEffects,
} from './controllers';
import { useI18n, useWorkspaceText, workspaceNotice } from './i18n';
import { telemetryBus } from './services/telemetryBus';
import {
    computeActiveSourceFiles,
    computeDownloadPlan,
    useDebugStore,
    useFirmwareStore,
    useSessionStore,
    useUiStore,
} from './stores';
import { getThemeById, getThemesVersion, subscribeThemes } from './theme/themes';
import { Badge, Banner, Button, IconButton, Select } from './ui';
import { dockController } from './workbench/dockController';
import { WorkbenchDock } from './workbench/WorkbenchDock';

// Retain the toolbar and recovery actions if an unsupported dump field
// reaches a panel in spite of format validation.
class PanelBoundary extends React.Component<{ replay: boolean; zh: boolean; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { useUiStore.getState().setErrorBanner(error.message); }
  componentDidUpdate(previous: Readonly<{ replay: boolean }>) {
    if (this.state.failed && previous.replay !== this.props.replay) this.setState({ failed: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const { zh, replay } = this.props;
    return <div className="flex-1 grid place-items-center">
      <Button onClick={() => replay ? void exitCrashDump() : this.setState({ failed: false })}>
        {replay ? (zh ? '退出离线复盘' : 'Exit offline review') : (zh ? '重新加载面板' : 'Reload panels')}
      </Button>
    </div>;
  }
}

function WorkbenchEffects({ files }: { files: ReturnType<typeof computeActiveSourceFiles> }) {
  useWorkbenchEffects(files);
  return null;
}

export default function App() {
  const tr = useWorkspaceText();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { t, locale } = useI18n();
  const [lanDialogOpen, setLanDialogOpen] = useState(false);

  const ui = useUiStore();
  // Opening a source tab during a step only invalidates the code panel.
  const fw = useFirmwareStore(useShallow(s => ({
    elf: s.elf, localSourceFiles: s.localSourceFiles, pathRules: s.pathRules,
    diskElfPending: s.diskElfPending, importFailed: s.importFailed, isParsingElf: s.isParsingElf,
    offlineCrashDump: s.offlineCrashDump, customSvd: s.customSvd,

  })));
  const sess = useSessionStore(useShallow(s => ({
    activeCoreIndex: s.activeCoreIndex, gdbConnected: s.gdbServerStatus.clientConnected, verifiedDownload: s.verifiedDownload,
    xpiOverrides: s.xpiFlashOverrides[s.selectedChipId],
    selectedChipId: s.selectedChipId, probexSession: s.probexSession, isFlashing: s.isFlashing,
    hostEnvironment: s.probe.hostEnvironment, connectionStatus: s.probe.status,
    discoveredProbes: s.discoveredProbes, selectedProbeSerial: s.selectedProbeSerial,
  })));
  const receipt = sess.verifiedDownload;
  const verified = receipt && receipt.elf === fw.elf && !fw.diskElfPending && !fw.isParsingElf &&
    receipt.chip === sess.selectedChipId && receipt.core === sess.activeCoreIndex &&
    receipt.transport === sess.probexSession?.activeTransport;
  const cortexQueryOpen = useSessionStore((s) => Boolean(s.cortexQuery));
  const dbg = useDebugStore(useShallow(s => ({
    peripherals: s.snapshot.peripherals, status: s.status,
    hasFault: (s.hardwareFaultReport ?? s.snapshot.fault).hasFault,
    breakpoints: s.breakpoints, setStatus: s.setStatus,
  })));

  const themesVersion = useSyncExternalStore(subscribeThemes, getThemesVersion, getThemesVersion);
  const activeTheme = useMemo(() => {
    void themesVersion;
    return getThemeById(ui.themeId);
  }, [ui.themeId, themesVersion]);
  const activeSourceFiles = useMemo(
    () => computeActiveSourceFiles(fw.elf, fw.localSourceFiles, fw.pathRules),
    [fw.elf, fw.localSourceFiles, fw.pathRules]
  );

  const downloadPlan = useMemo(
    () =>
      computeDownloadPlan(
        fw.elf,
        sess.selectedChipId,
        fw.importFailed,
        fw.isParsingElf,
        fw.offlineCrashDump,
        sess.xpiOverrides
      ),
    [fw.elf, sess.selectedChipId, fw.importFailed, fw.isParsingElf, fw.offlineCrashDump, sess.xpiOverrides]
  );

  const selectedProbe = sess.discoveredProbes.find(d => d.serialNumber === sess.selectedProbeSerial);
  const offline = !!sess.selectedProbeSerial && !sess.probexSession && !selectedProbe;
  // Keep the bound identity visible even if a scan temporarily omits the probe.
  const probeId = sess.selectedProbeSerial.replace(/^tcp:\/\/([^#]+).*$/, '$1');
  const probeTitle = selectedProbe
    ? `${selectedProbe.productName} · ${selectedProbe.networkAddress ?? selectedProbe.serialNumber}`
    : sess.selectedProbeSerial || t('toolbar.selectProbe');
  const caps = deviceCapabilities(sess.selectedChipId, sess.probexSession, sess.activeCoreIndex);
  const wch = targetProfile(sess.selectedChipId).wch;
  const scripted = requiresCortexHalt(importedCortexTarget(sess.selectedChipId));
  const canTransfer = (kind: string | undefined) => kind === 'ram' ? caps.canLoadRam : caps.canDownload;
  const canDownload = Boolean(wch?.mode !== 'debug' && (!sess.probexSession?.activeTransport || canTransfer(downloadPlan?.kind)) && downloadPlan?.segments && !fw.diskElfPending && !sess.isFlashing && !fw.isParsingElf);
  const destination = fw.isParsingElf
    ? tr("解析中")
    : fw.importFailed
    ? tr("导入失败")
    : downloadPlan?.error
    ? tr("地址无效")
    : downloadPlan?.label;
  const confirmation = ui.confirmDownload;
  const external = confirmation?.external;
  const flashTarget = confirmation?.kind === 'flash' && targetProfile(confirmation.chip).cortexEngine;
  const destinationHint = downloadPlan?.error
    ? workspaceNotice(locale, downloadPlan.error)
    : downloadPlan?.detail;

  const displayedPeripherals = fw.customSvd
    ? fw.customSvd.peripherals
    : dbg.peripherals;
  const hardwareAttachedNow = Boolean(
    sess.probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );

  const entryBusy = useStore(probeEntryBusy);
  const probeSelectionLocked =
    sess.isFlashing ||
    entryBusy ||
    sess.connectionStatus === 'connecting' ||
    Boolean(sess.probexSession?.activeTransport) ||
    Boolean(sess.probexSession?.reconnectRequired);
  const controlPending = useStore(telemetryBus.pendingControls, count => count > 0);
  const gdbRunning = useSessionStore(s => s.gdbServerStatus.running);
  const entryDisabled = !!fw.offlineCrashDump || entryBusy || sess.isFlashing || fw.isParsingElf || sess.connectionStatus === 'connecting' ||
    !sess.selectedChipId || offline || (!sess.probexSession && sess.hostEnvironment === 'tauri' && !sess.selectedProbeSerial);
  const canControl = hardwareAttachedNow && !entryDisabled && !controlPending &&
    !sess.gdbConnected && !ui.confirmDownload;
  const commandPaletteActions = useMemo(
    () =>
      buildCommandPaletteActions({
        tr,
        density: ui.density,
        selectedChipId: sess.selectedChipId,
        canControl,
        canProgram: !ui.confirmDownload && !entryDisabled && canDownload && !gdbRunning && !controlPending,
        canErase: !!targetProfile(sess.selectedChipId).builtinFlash && canControl && !gdbRunning,
        onTriggerLoadElf: () => openWorkspaceFiles('elf', fileInputRef.current),
      }),
    [tr, ui.density, sess.selectedChipId, entryDisabled, canDownload, gdbRunning, controlPending, canControl, ui.confirmDownload]
  );

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    ui.setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void loadElfFile(file);
  };

  return (
    <div
      inert={sess.isFlashing && !cortexQueryOpen}
      aria-busy={sess.isFlashing}
      onDragOver={(e) => {
        e.preventDefault();
        if (!ui.isDraggingFile) ui.setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) ui.setIsDraggingFile(false);
      }}
      onDrop={handleDrop}
      className="h-screen w-screen flex flex-col bg-oz-canvas text-oz-text overflow-hidden relative"
    >
      <WorkbenchEffects files={activeSourceFiles} />
      {/* Hidden ELF file picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".elf,.axf,.out,.bin,*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void loadElfFile(f);
          e.target.value = '';
        }}
      />

      {/* Top Navigation & Perspective Switcher */}
      <TopBar
        density={ui.density}
        hostEnvironment={sess.hostEnvironment}
        hasActiveFault={fw.offlineCrashDump?.bundle.fault.hasFault ?? dbg.hasFault}
        onOpenCommandPalette={() => ui.setCommandPaletteOpen(true)}
      />

      {/* Debugger Control Strip */}
      <DebugToolbar
        elf={fw.elf}
        status={dbg.status}
        breakpointCount={dbg.breakpoints.filter((b) => b.enabled).length}
        activeTheme={activeTheme}
        density={ui.density}
        onSelectTheme={ui.setThemeId}
        onToggleDensity={ui.toggleDensity}
        connected={hardwareAttachedNow}
        targetControls={
          <>
            <ConnectionSettings>
              <Button
                variant="secondary"
                mono
                onClick={() => openWorkspaceFiles('elf', fileInputRef.current)}
                data-debug-engine={fw.elf.fileSize ? (fw.elf.nativeImageId ? 'native' : fw.elf.wasmImageId ? 'wasm' : 'typescript') : undefined}
                title={fw.elf.restoredFromCache ? tr("本机缓存副本，未检查磁盘更新。点击重新选择 ELF。") :
                  fw.elf.fileSize ? tr("切换 ELF 固件") + ' · ' + fw.elf.fileName + (fw.elf.wasmImageId ? ' · Rust/WASM' : '') : t('nav.openElf')}
                className="w-[168px] max-[1080px]:flex-1 min-w-0 max-[1152px]:w-28 min-[1440px]:max-[1504px]:w-28"
              >
                <FileCode2 className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                {fw.elf.restoredFromCache && <span className="text-[10px] text-oz-warning-text shrink-0">{tr("缓存")}</span>}
                <span className="truncate">{fw.elf.fileSize ? fw.elf.fileName : t('nav.openElf')}</span>
              </Button>
              <Select
                aria-label={t('toolbar.selectProbe')}
                data-testid="probe-selector"
                title={probeTitle}
                className="w-[196px] shrink-0 disabled:opacity-100 disabled:text-oz-secondary"
                disabled={probeSelectionLocked}
                value={sess.selectedProbeSerial}
                onChange={(e) => void selectProbeSerial(e.target.value)}
              >
                <option value="">{t('toolbar.selectProbe')}</option>
                {sess.selectedProbeSerial && !selectedProbe && (
                  <option value={sess.selectedProbeSerial}>{offline ? tr('离线') + ' · ' : ''}{probeId}</option>
                )}
                {sess.discoveredProbes.map((d) => (
                  <option key={d.id} value={d.serialNumber}>
                    {d === selectedProbe ? probeId : `${d.networkAddress ?? d.serialNumber} · ${d.productName}`}
                  </option>
                ))}
              </Select>
              <IconButton
                variant="secondary"
                title={sess.hostEnvironment === 'tauri' ? t('toolbar.refreshProbe') : tr('授权 / 扫描 ProbeX WebUSB 设备')}
                aria-label={sess.hostEnvironment === 'tauri' ? t('toolbar.refreshProbe') : tr('授权 / 扫描 ProbeX WebUSB 设备')}
                disabled={probeSelectionLocked}
                onClick={sess.hostEnvironment === 'tauri' ? scanProbes : requestWebUsbProbe}
              >
                <RefreshCw className="w-3.5 h-3.5 text-oz-muted" />
              </IconButton>
              {sess.hostEnvironment === 'tauri' && (
                <IconButton
                  variant="secondary"
                  title={locale === 'zh-CN' ? '局域网 / TCP 探针' : 'LAN / TCP Probes'}
                  aria-label={locale === 'zh-CN' ? '局域网 / TCP 探针' : 'LAN / TCP Probes'}
                  disabled={probeSelectionLocked}
                  onClick={() => setLanDialogOpen(true)}
                >
                  <Network className="w-3.5 h-3.5 text-oz-muted" />
                </IconButton>
              )}
            </ConnectionSettings>
            <Button
              variant={hardwareAttachedNow ? 'secondary' : 'accent'}
              className="w-38"
              title={scripted && !hardwareAttachedNow ? tr('运行目标初始化流程并暂停，不下载固件') : undefined}
              data-testid={hardwareAttachedNow ? 'release-target' : 'attach-target'}
              disabled={entryDisabled || (hardwareAttachedNow && (controlPending || gdbRunning))}
              onClick={asyncCallback(async () => {
                if (hardwareAttachedNow) releaseTransport();
                else await connectProbeX(sess.hostEnvironment === 'tauri' ? 'tauri-usb' : 'webusb', wch || scripted ? 'halt' : 'attach');
              })}
            >
              {hardwareAttachedNow ? <Unplug className="w-3.5 h-3.5" /> : <Plug className="w-3.5 h-3.5" />}
              {hardwareAttachedNow ? t('toolbar.release') : wch || scripted ? (locale === 'en-US' ? 'Connect and Halt' : '连接并暂停') : sess.probexSession?.targetLost
                ? t('toolbar.reattach') : t('toolbar.attach')}
            </Button>
            {/* Start a new row by window width, never by the current translation
                or the transient connection / verification state. */}
            <div className="flex flex-1 min-[1080px]:max-[1440px]:flex-none min-[1080px]:max-[1440px]:w-full min-w-0 items-center gap-1.5 max-[800px]:gap-1">
              <Button
                variant="secondary"
                className="w-40 max-[800px]:w-9"
                aria-label={t('toolbar.downloadDebug')}
                title={`${t('toolbar.downloadDebug')} (Ctrl+F5)`}
                disabled={entryDisabled || !canDownload || gdbRunning || controlPending}
                onClick={() => void flashCurrentElf(true, true)}
              >
                <Download className="w-3.5 h-3.5" />
                <span className="max-[800px]:sr-only">{t('toolbar.downloadDebug')}</span>
              </Button>
              {destination && (
                <Badge tone="neutral" data-testid="destination" className="min-w-0 shrink!"
                  title={[destination, destinationHint].filter(Boolean).join(' · ')}>
                  <span className="truncate"><span className="max-[1080px]:hidden min-[1440px]:max-[1720px]:hidden">{t('toolbar.destination')} · </span>{destination}</span>
                </Badge>
              )}
              {/* A probe can report a session before attaching to the target.
                  Keep these transient controls out of the connection button row's sizing. */}
              <div className="flex items-center gap-1.5 shrink-0 h-7 w-44 max-[1080px]:w-24 min-[1440px]:max-[1720px]:w-24">
                {sess.probexSession && !hardwareAttachedNow && (
                  <IconButton data-testid="disconnect-probe" variant="secondary" title={t('toolbar.disconnect')} onClick={asyncCallback(disconnectProbeX)}
                    disabled={entryBusy || sess.isFlashing || sess.connectionStatus === 'connecting'}>
                    <Unplug className="w-3.5 h-3.5" />
                  </IconButton>
                )}
                {sess.probexSession?.targetLost && <Badge tone="neutral" title={t('toolbar.unavailable')}>
                  <span className="hidden max-[1080px]:inline min-[1440px]:max-[1720px]:inline">{locale === 'zh-CN' ? '失联' : 'Lost'}</span>
                  <span className="max-[1080px]:hidden min-[1440px]:max-[1720px]:hidden">{t('toolbar.unavailable')}</span>
                </Badge>}
                {hardwareAttachedNow && !fw.offlineCrashDump && fw.elf.fileSize > 0 && <Badge tone={verified ? 'success' : 'neutral'}
                  title={verified ? t('toolbar.verified') : t('toolbar.unverified')}>
                  <span className="hidden max-[1080px]:inline min-[1440px]:max-[1720px]:inline">{verified ? tr('已校验') : tr('未校验')}</span>
                  <span className="max-[1080px]:hidden min-[1440px]:max-[1720px]:hidden">{verified ? t('toolbar.verified') : t('toolbar.unverified')}</span>
                </Badge>}
              </div>
            </div>
          </>
        }
        onRun={runTarget}
        onHalt={haltTarget}
        onStepOver={() => void controlStep('over')}
        onStepInto={() => void controlStep('into')}
        onStepOut={() => void controlStep('out')}
        onInstStep={() => void controlStep('inst')}
        onReset={() => runProbeQuickAction('reset')}
        onOpenFaultInspector={() => dockController.openOrFocusPanel('fault-inspector')}
        onExportProfile={exportProfile}
        onImportProfile={(file) => void importProfile(file)}
        offlineDumpActive={fw.offlineCrashDump !== null}
        onExportCrashDump={exportCrashDump}
        onImportCrashDump={(file) => void importCrashDump(file)}
      />

      <McpActivity />
      {/* Contextual Status & Confirmation Banners */}
      {!fw.offlineCrashDump && confirmation && confirmation.chip === sess.selectedChipId &&
        (confirmation.kind !== 'flash_xip' || confirmation.xpiOverrides === sess.xpiOverrides) &&
        (external || (downloadPlan?.segments && confirmation.kind === downloadPlan.kind)) && (
        <Banner
          tone="warning"
          role="alertdialog"
          icon={<AlertTriangle className="w-4 h-4" />}
          actions={
            <>
              <Button variant="secondary" size="xs" onClick={() => ui.setConfirmDownload(null)}>
                {tr("取消")}
              </Button>
              <Button
                variant="warning"
                size="xs"
                disabled={confirmation.elf !== fw.elf || !hardwareAttachedNow || entryDisabled || gdbRunning || controlPending || !canTransfer(confirmation.kind) ||
                  (external ? fw.diskElfPending || fw.isParsingElf || sess.isFlashing : !canDownload)}
                onClick={() => void flashCurrentElf(true, true, true)}
              >
                {confirmation.kind === 'ram' ? tr("确认写入 RAM") : tr("确认烧录")}
              </Button>
            </>
          }
        >
          <span className="font-mono">
            {confirmation.kind === 'ram' ? tr("即将写入 RAM，校验后保持暂停 ·")
              : confirmation.kind === 'flash' ? tr("即将写入 Flash ·") : tr("即将写入 Flash XIP ·")} {external?.name ?? confirmation.elf.fileName} · {external?.detail ?? destinationHint} ·{' '}
            {flashTarget && (flashTarget.flashBank || flashTarget.autoBanks) && `${flashTarget.deviceName} · AP${flashTarget.ap} · ${flashTarget.flashBank?.name ?? flashTarget.autoBanks?.map(b => b.name).join(' + ')} · `}
            {confirmation.kind === 'flash_xip' && <>
              {supportedTarget(confirmation.chip)?.name} · Hart {confirmation.core} · {confirmation.xpiDetail} ·{' '}
              {locale === 'zh-CN' ? '按探测到的整扇区擦写，保留范围外数据' : 'Whole detected sectors, preserving bytes outside the image'} ·{' '}
            </>}
            {wch && `${supportedTarget(sess.selectedChipId)?.name} · ${wch.core} · Hart ${wch.hart} · `}{sess.probexSession?.deviceLabel}
          </span>
        </Banner>
      )}

      {fw.offlineCrashDump && (
        <Banner
          tone="warning"
          icon={<History className="w-3.5 h-3.5" />}
          actions={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void exitCrashDump()}
            >
              {tr("退出离线复盘")}
            </Button>
          }
        >
          <span className="font-mono truncate block">
            {tr("离线故障复盘模式 ·")} {fw.offlineCrashDump.bundle.elfFileName} {tr("· 采集于")}{' '}
            {fw.offlineCrashDump.bundle.capturedAt.slice(0, 19).replace('T', ' ')} · PC=0x
            {(fw.offlineCrashDump.bundle.pc >>> 0).toString(16).padStart(8, '0')}
            {fw.offlineCrashDump.bundle.notes ? ` · ${fw.offlineCrashDump.bundle.notes}` : ''}
          </span>
        </Banner>
      )}

      {ui.diskNotice && <Banner tone="info">{workspaceNotice(locale, ui.diskNotice)}</Banner>}
      {fw.isParsingElf && (
        <Banner tone="info">
          <span className="font-mono">
            {tr("正在后台 Worker 线程解析 ELF 节区、反汇编与 DWARF .debug_line 源码行号表...")}
          </span>
        </Banner>
      )}

      {sess.probexSession?.reconnectRequired && (
        <Banner tone="danger" role="alert" icon={<AlertTriangle className="w-4 h-4" />}
          actions={<Button variant="warning" onClick={asyncCallback(() => disconnectProbeX())}>{t('toolbar.disconnect')}</Button>}>
          <span className="break-words">
            {sess.probexSession.reconnectReason && <>{sess.probexSession.reconnectReason} · </>}
            {tr('请断开调试器，重新连接后再继续。')}
          </span>
        </Banner>
      )}
      {ui.errorBanner && !sess.probexSession?.reconnectRequired && (
        <Banner
          tone="danger"
          role="alert"
          className="absolute bottom-8 inset-x-3 z-20 mx-auto w-fit max-w-[min(42rem,calc(100%-1.5rem))] rounded border bg-oz-panel! shadow-lg"
          icon={<AlertTriangle className="w-4 h-4" />}
          actions={
            <IconButton
              variant="ghost"
              size="xs"
              aria-label={tr("关闭错误提示")}
              onClick={() => ui.setErrorBanner(null)}
              className="text-oz-danger-text hover:text-oz-danger-text"
            >
              <X className="w-3.5 h-3.5" />
            </IconButton>
          }
        >
          <span className="block max-h-[30vh] overflow-y-auto [overflow-wrap:anywhere]">{workspaceNotice(locale, ui.errorBanner)}</span>
        </Banner>
      )}

      {/* Ozone-grade Dockable Multi-Panel Workbench */}
      <PanelBoundary replay={!!fw.offlineCrashDump} zh={locale === 'zh-CN'}>
        <WorkbenchDock />
      </PanelBoundary>

      {/* 24px Desktop Instrument Status Bar */}
      <StatusBar />

      {/* Global Ctrl+K Command & Symbol Palette */}
      <CommandPalette
        open={ui.commandPaletteOpen}
        onClose={() => ui.setCommandPaletteOpen(false)}
        actions={commandPaletteActions}
        symbols={fw.elf.symbols}
        sourceFiles={activeSourceFiles}
        peripherals={displayedPeripherals}
        onJumpToCode={(addr) => {
          jumpToAddress(addr, false);
          dockController.openOrFocusPanel('code-disasm');
        }}
        onJumpToMemory={(addr) => {
          jumpToAddress(addr, true);
          dockController.openOrFocusPanel('memory-hex');
        }}
        onOpenSourceFile={(path) => {
          selectSourceFile(path);
          dockController.openOrFocusPanel('code-disasm');
        }}
      />

      <CortexQueryDialog />
      {lanDialogOpen && <LanProbeDialog onClose={() => setLanDialogOpen(false)} />}

      {/* Drag & Drop Overlay */}
      {ui.isDraggingFile && (
        <div className="absolute inset-0 z-50 bg-oz-canvas/90 border-2 border-dashed border-oz-accent flex items-center justify-center pointer-events-none">
          <div className="text-center space-y-2">
            <Upload className="w-10 h-10 text-oz-accent-text mx-auto" />
            <div className="font-display text-lg font-semibold text-oz-text">
              {tr("释放以解析本地 ELF 二进制固件")}
            </div>
            <div className="text-xs font-mono text-oz-muted">
              {tr("支持 HPMicro RV32、Arm Cortex-M 与 WCH RISC-V 小端 ELF32 固件")}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
