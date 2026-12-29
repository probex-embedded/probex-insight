// SPDX-License-Identifier: BSD-3-Clause
import { matchesWchId, wchLinks, type WchDebugProfile, type WchIsp } from './wch';
import { pickSupportedClockHz, supportsLink, transportFrequenciesHz } from './attachPreference';
import { supportsTransport } from './platform';
import { cortexTargetAp, supportsSwo, targetProfile } from './targetProfile';
import { decodeTapOrDpIdentity, formatHardwareSummary, type DetectedHardwareIdentity } from './targetDetection';
import {
  buildRiscvReadMemoryPayload,
  buildArmAttachJtagPayload,
  buildArmDpSelectPayload,
  buildArmDpTransfer,
  buildSwdTargetSelect,
  parseArmNativeDebugResponse,
  parseSwdTargetSelect,
  buildArmProbeSwdPayload,
  buildConfigurePayload,
  checkArmDpWriteReceipt,
  parseArmAttachJtagResponse,
  parseArmProbeSwdResponse,
  parseConfigureResponse,
  parseElectricalSetResponse,
  parseElectricalStatusResponse,
  parseRiscvHartStatusResponse,
  parseRiscvInterfaceInfoResponse,
  PROBEX_TRANSPORT_KIND_META,
  ProbeXArmOp,
  ProbeXControlOp,
  ProbeXDebugTransportKind,
  ProbeXElectricalStatus,
  ProbeXFlags,
  ProbeXFrame,
  ProbeXRiscvOp,
  ProbeXStatus,
  ProbeXTunnel,
  ProbeXVoltagePreset,
} from './probexProtocol';
import { ParsedElfImage } from '../types/debugger';
import type { ProbeXDiscoveredSession, StepResult } from './probeTypes';
import { ProbeXTauriUsbTransport } from './transport/tauriUsb';
import { RiscvDebug } from './session/riscvDebug';
import { ProbeDiscoveryError, ProbeXResponseError } from './session/requestQueue';
import {
  captureSwo, readSwoCapabilities, SwoOwnershipError, SwoRestoreError, type SwoRecording, type SwoSink,
} from './protocol/swo';
import { captureNativeSwo, resolveSwoMemory, type NativeCapture, type SramWindow } from './nativeSwo';
import { canConfigureSwoTarget, nativeSwoProfile, SwoTarget, type SwoTargetPreview } from './swoTarget';
import { PeriodicCapture } from './session/capture';
import { RttChannel } from './session/rtt';
import { stepSourceOver, stepSourceOut } from './session/targetControl';

export type * from './probeTypes';
export { listProbeXUsbDevices, requestProbeXUsbDevice, ProbeXWebUsbTransport } from './transport/webUsb';
export { ProbeXWsBridgeTransport } from './transport/webSocket';
export { ProbeXTauriUsbTransport } from './transport/tauriUsb';

export class ProbeXSessionClient extends RiscvDebug {
  private readonly capture = new PeriodicCapture(
    this, this.transport, this.callbacks, session => { this.session = session; },
    () => this.allocTag(), (address, length) => this.sbaAddress(address, length),
  );
  private readonly rtt: RttChannel = new RttChannel(this, this.transport, (...args) => this.rvRttBuffer(...args));

  // ==========================================================================
  // High-Level Target & Debug Operations Mapped to ProbeX V2.0 Opcodes
  // ==========================================================================

  public getDesktopSessionId(): number | undefined {
    return this.transport instanceof ProbeXTauriUsbTransport ? this.transport.usbSessionId : undefined;
  }

  public async setVoltagePreset(preset: ProbeXVoltagePreset): Promise<ProbeXElectricalStatus | null> {
    this.assertSwoTargetIdle();
    if (this.scriptTarget) await this.releaseTransport();
    const res = await this.request(
      ProbeXTunnel.Control,
      ProbeXControlOp.ELECTRICAL,
      new Uint8Array([0x02, preset])
    );
    const parsed = parseElectricalSetResponse(res.payload);
    if (parsed.sessionReset && this.session) {
      this.resetPeriodicStream();
      this.session = { ...this.session, activeTransport: null, streaming: false };
      this.callbacks.onSessionUpdate(this.session);
    }
    const stRes = await this.request(
      ProbeXTunnel.Control,
      ProbeXControlOp.ELECTRICAL,
      new Uint8Array([0x01])
    );
    const status = parseElectricalStatusResponse(stRes.payload);
    if (this.session) {
      this.session = {
        ...this.session,
        electricalStatus: status,
      };
      this.callbacks.onSessionUpdate(this.session);
    }
    return status;
  }

  // CH5xx exposes byte-wide IDs after halt. Do not publish a session until both match.
  async readWchIspIdentity(p: WchIsp | Extract<WchDebugProfile,{mode:'debug'}>, guard: () => void) {
    const byte = async (address:number) => {
      guard();
      const {payload} = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.READ_MEMORY_PROGBUF,
        buildRiscvReadMemoryPayload(address,1,1));
      if (payload.length !== 1) throw Error('Short WCH identity reply');
      return payload[0]!;
    };
    const chip = await byte(p.idAddress);
    if (!p.ids.includes(chip) || ('safe' in p && await byte(p.idAddress+1) !== p.safe))
      throw Error('WCH identity mismatch');
    if ('idBit' in p && p.idBit !== undefined && (await byte(p.idAddress-1) >>> 7) !== p.idBit)
      throw Error('WCH identity mismatch');
    // CH584 and CH592 both report 0x92. CPBR distinguishes the debug modules.
    if ('checkCpbr' in p && p.checkCpbr) {
      guard();
      const {payload} = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.DMI_READ,Uint8Array.of(0x7c,0,0,0));
      if (payload.length !== 4 || payload.every(b=>b===255) || !!(payload[2]! & 3) !== p.extended) throw Error('WCH CPBR mismatch');
    }
    guard();
    return chip;
  }

  private async discoverRiscv(kind: ProbeXDebugTransportKind, generation: number): Promise<number> {
    const query = () => this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.GET_INTERFACE_INFO);
    let response;
    try {
      response = await query();
    } catch (error) {
      // Switching back from OScan1 or recovering from an overclocked JTAG attempt
      // can leave the TAP out of sync. Retry discovery on four-wire JTAG once
      // after a 24-cycle TMS=1 TAP reset without resetting the target CPU.
      const retryable =
        error instanceof ProbeXResponseError &&
        (error.frame.aux === ProbeXStatus.IO_FAULT || error.frame.aux === ProbeXStatus.VERSION_MISMATCH);
      if (!retryable ||
          kind !== ProbeXDebugTransportKind.RiscvJtag ||
          !this.session?.tunnels.some(t => t.tunnelId === ProbeXTunnel.RawJtag)) throw error;
      const sync = await this.request(ProbeXTunnel.RawJtag, 2,
        new Uint8Array([0, 24, 0, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0x2a]));
      if (sync.payload.length !== 5 || sync.payload[0] !== 24 || sync.payload[1]) throw error;
      response = await query();
    }
    const info = parseRiscvInterfaceInfoResponse(response.payload);
    if (info.transport !== kind || info.generation !== generation) {
      throw new Error('ProbeX RISC-V transport configuration mismatch');
    }
    if (kind === ProbeXDebugTransportKind.RiscvJtag || kind === ProbeXDebugTransportKind.RiscvCjtag) {
      if (!info.idcode || info.idcode === 0xffffffff) throw new Error('Invalid RISC-V IDCODE');
      const expected = targetProfile(this.targetId).idcode;
      if (expected !== undefined && info.idcode !== expected)
        throw Error(
          `JTAG IDCODE 与目标配置不符 · 0x${(info.idcode >>> 0).toString(16).toUpperCase().padStart(8, '0')}`
        );
      const dm = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.GET_DM_INFO);
      if (dm.payload.length !== 28 || !dm.payload[0]) throw new Error('Invalid RISC-V debug module');
      await this.selectHart(0);
    }
    const wch = targetProfile(this.targetId).wch;
    if (wch) {
      const required = (1 << 1) | (1 << 6) | (1 << 17);
      if ((info.caps0 & required) !== required) throw Error('WCH firmware lacks DMI, run control or register access');
      const isp = wch.mode === 'isp' || wch.mode === 'debug';
      const legacy = wch.idAddress === 0x1ffff884;
      const memory = (1 << 11) | (1 << 19);
      if ((isp || legacy) && (info.caps0 & memory) !== memory) throw Error('WCH identity requires progbuf');
      const id = (await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.DMI_READ, Uint8Array.of(0x7f,0,0,0))).payload;
      let chip = id.length === 4 ? new DataView(id.buffer,id.byteOffset).getUint32(0,true) : 0;
      if (id.length !== 4 || (isp || legacy ? chip !== 0 : !matchesWchId(wch,chip)))
        throw Error('WCH DMI chip ID mismatch');
      if (wch.mode === 'shared') await this.selectHart(wch.hart);
      const stop = parseRiscvHartStatusResponse((await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.HALT)).payload);
      if (!stop.halted || (stop.flags & 14) || stop.hartIndex !== wch.hart) throw Error('WCH hart did not halt');
      if (legacy) {
        const {payload} = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.READ_MEMORY_PROGBUF,
          buildRiscvReadMemoryPayload(wch.idAddress,1,4));
        chip = payload.length===4 ? new DataView(payload.buffer,payload.byteOffset).getUint32(0,true) : 0;
        if (!matchesWchId(wch,chip)) throw Error('WCH identity mismatch');
      }
      if (wch.mode === 'fast') {
        const [arch, impl] = await this.readRv32Registers([0xf12,0xf13]);
        if (arch !== parseInt(wch.marchid,16) || impl !== parseInt(wch.mimpid,16)) throw Error('WCH core mismatch');
      } else if ((await this.readRv32Registers([0x7b1]))[0] === undefined) throw Error('Missing WCH DPC');
      if (wch.mode === 'shared' && (await this.readRv32Registers([0xf14]))[0] !== wch.hart)
        throw Error('WCH MHARTID mismatch');
      this.activeCoreIndex = wch.hart;
      info.idcode = isp ? await this.readWchIspIdentity(wch, () => {
        if (targetProfile(this.targetId).wch !== wch) throw Error('WCH target changed');
      }) : chip;
    }
    this.rvCaps = info;
    return info.idcode;
  }

  protected validateLink(kind: ProbeXDebugTransportKind, clockHz: number): void {
    if (this.session?.reconnectRequired) throw Error('Disconnect and reconnect before continuing');
    if (targetProfile(this.targetId).wch && !supportsLink(wchLinks(this.targetId, this.session?.transports ?? []), {kind,clockHz}))
      throw Error('WCH interface or clock unavailable');
    if (!supportsTransport(this.targetId, kind))
      throw Error('当前版本仅支持 HPMicro 目标及其已配置的调试接口');
    if (this.session && !supportsLink(this.session.transports, { kind, clockHz }))
      throw Error('调试器不支持所选时钟');
  }

  // A successful DPIDR read alone does not establish MEM-AP access.
  protected async reconnectPsoc6() {
    const active = this.session?.activeTransport;
    if (!active) throw Error('Missing PSoC 6 session');
    const hz = active.clockHz;
    if (active.kind === ProbeXDebugTransportKind.ArmJtag) {
      const res = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.ATTACH_JTAG,
        buildArmAttachJtagPayload(hz, 18));
      if (parseArmAttachJtagResponse(res.payload).idcode !== active.idcodeOrDpidr)
        throw Error('PSoC 6 JTAG ID changed');
    } else {
      const res = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.PROBE_SWD,
        buildArmProbeSwdPayload(hz));
      const port = parseArmProbeSwdResponse(res.payload);
      if (port.ack !== 1 || port.dpidr !== active.idcodeOrDpidr) throw Error('PSoC 6 SWD ID changed');
      await this.powerUpSwd(hz);
    }
  }

  private async powerUpSwd(clockHz: number, identifying = false) {
    const transfer = (offset: 0 | 4 | 8, value?: number) => identifying
      ? this.identityRequest('dp', clockHz, offset, value)
      : this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.TRANSFER_SWD, buildArmDpTransfer(clockHz, offset, value));
    // Clear sticky errors, select bank 0 and request both power domains.
    for (const [offset, value] of [[0, 0x1e], [8, 0], [4, 0x5000_0000]] as const) {
      const { payload } = await transfer(offset, value);
      if (payload[0] !== 1 || (payload.length !== 4 && payload.length !== 1))
        throw Error('SWD power request not acknowledged');
    }
    const deadline = performance.now() + 200;
    do {
      const { payload } = await transfer(4);
      if (payload.length !== 8 || payload[0] !== 1) throw Error('Invalid SWD CTRL/STAT response');
      if ((payload[7]! & 0xa0) === 0xa0) return;
      await new Promise(resolve => setTimeout(resolve, 2));
    } while (performance.now() < deadline);
    throw Error('SWD debug/system power-up timed out');
  }

  /**
   * Non-intrusive hardware identity discovery across available probe interfaces.
   * Reads SWD DPIDR (+ architectural SCB CPUID 0xE000ED00) or JTAG IDCODE without
   * resetting, halting, or writing target RAM/Flash, and always releases the link.
   */
  public async probeTargetIdentity(): Promise<DetectedHardwareIdentity | null> {
    this.assertScriptIdle();
    const active = this.session?.activeTransport;
    if (active) {
      return decodeTapOrDpIdentity(active.arch, active.kind, active.idcodeOrDpidr);
    }
    this.assertCanIdentify();
    const transports = this.session?.transports ?? [];
    if (!transports.some(t => t.available && [
      ProbeXDebugTransportKind.ArmSwd, ProbeXDebugTransportKind.ArmJtag,
      ProbeXDebugTransportKind.RiscvJtag, ProbeXDebugTransportKind.RiscvCjtag,
    ].includes(t.kind))) throw new ProbeDiscoveryError('当前调试器没有可用的目标探测接口');
    const safeClock = (kind: ProbeXDebugTransportKind) => {
      const rec = transports.find((t) => t.kind === kind && t.available);
      if (!rec) return null;
      const rates = transportFrequenciesHz(rec);
      return rates.length ? (pickSupportedClockHz(rates, 1_000_000) ?? rates[0]!) : 1_000_000;
    };
    // Report an identity only after the probe confirms it has returned to idle.
    // A failed release also forbids trying another link on this session.
    const attempt = async (probe: () => Promise<DetectedHardwareIdentity | undefined>) => {
      let found: DetectedHardwareIdentity | undefined;
      let blocked: ProbeDiscoveryError | undefined;
      try {
        found = await probe();
      } catch (error) {
        // A non-responsive target can still answer on the next transport.
        if (error instanceof ProbeDiscoveryError) blocked = error;
      }
      try {
        this.assertCanIdentify();
        await this.request(ProbeXTunnel.Control, ProbeXControlOp.RELEASE);
      } catch (error) {
        this.markReconnectRequired();
        const reason = error instanceof Error ? error.message : String(error);
        throw new ProbeDiscoveryError([
          '无法确认探测接口已释放，请断开并重新连接调试器',
          found && formatHardwareSummary(found), reason,
        ].filter(Boolean).join(' · '));
      }
      if (blocked) {
        this.markReconnectRequired();
        throw blocked;
      }
      return found;
    };
    const readArmCpuid = async (clockHz: number): Promise<number | undefined> => {
      try {
        const res = await this.identityRequest('armSnapshot', clockHz);
        const cpuid = parseArmNativeDebugResponse(res.payload, 1).cpuid;
        if (cpuid && cpuid !== 0xffff_ffff) return cpuid >>> 0;
      } catch (error) {
        if (error instanceof ProbeDiscoveryError) throw error;
        // Fallback to direct 32-bit MEM_READ of architectural SCS CPUID (0xE000ED00).
      }
      try {
        const res = await this.identityRequest('cpuid', clockHz);
        if (res.payload.byteLength === 4) {
          const cpuid = new DataView(
            res.payload.buffer,
            res.payload.byteOffset,
            4
          ).getUint32(0, true);
          if (cpuid && cpuid !== 0xffff_ffff) return cpuid >>> 0;
        }
      } catch (error) {
        if (error instanceof ProbeDiscoveryError) throw error;
        // Target AP0 may be in deep sleep or protected; DPIDR alone is still valid.
      }
      return undefined;
    };

    const swdClock = safeClock(ProbeXDebugTransportKind.ArmSwd);
    if (swdClock !== null) {
      const found = await attempt(async () => {
        const res = await this.identityRequest('swd', swdClock);
        const parsed = parseArmProbeSwdResponse(res.payload);
        if (parsed.ack === 1 && (parsed.dpidr & 1) && parsed.dpidr !== 0xffff_ffff) {
          let cpuid: number | undefined;
          try {
            await this.powerUpSwd(swdClock, true);
            cpuid = ((parsed.dpidr >>> 12) & 15) === 3
              ? await this.readAdiV6Cpuid(swdClock)
              : await readArmCpuid(swdClock);
          } catch (error) {
            if (error instanceof ProbeDiscoveryError) throw error;
            // Keep DPIDR even if debug power-up is gated.
          }
          return decodeTapOrDpIdentity(
            'ARM_CORTEX_M',
            ProbeXDebugTransportKind.ArmSwd,
            parsed.dpidr,
            cpuid
          );
        }
      });
      if (found) return found;
    }

    for (const rvKind of [
      ProbeXDebugTransportKind.RiscvJtag,
      ProbeXDebugTransportKind.RiscvCjtag,
    ] as const) {
      const rvClock = safeClock(rvKind);
      if (rvClock === null) continue;
      const found = await attempt(async () => {
        const cfgRes = await this.identityRequest('configure', rvClock, rvKind);
        const cfg = parseConfigureResponse(cfgRes.payload);
        if (cfg.activeKind !== rvKind) return;
        let infoRes;
        try {
          infoRes = await this.identityRequest('interfaceInfo');
        } catch (error) {
          if (error instanceof ProbeDiscoveryError) throw error;
          if (
            rvKind === ProbeXDebugTransportKind.RiscvJtag &&
            this.session?.tunnels.some((t) => t.tunnelId === ProbeXTunnel.RawJtag)
          ) {
            await this.identityRequest('jtagWake');
            infoRes = await this.identityRequest('interfaceInfo');
          }
        }
        if (infoRes) {
          const info = parseRiscvInterfaceInfoResponse(infoRes.payload);
          if (info.idcode && info.idcode !== 0xffff_ffff && (info.idcode & 1)) {
            return decodeTapOrDpIdentity('RISCV_RV32', rvKind, info.idcode);
          }
        }
      });
      if (found) return found;
    }

    const armJtagClock = safeClock(ProbeXDebugTransportKind.ArmJtag);
    if (armJtagClock !== null) {
      for (const bypass of [0, 5] as const) {
        const found = await attempt(async () => {
          const res = await this.identityRequest('armJtag', armJtagClock, bypass);
          const { idcode } = parseArmAttachJtagResponse(res.payload);
          if (idcode !== 0x1000_563d) {
            // The TAP IDCODE does not identify the DP version. Older probes
            // may only support the legacy snapshot command on JTAG.
            let dpv3 = false;
            try {
              const { payload } = await this.identityRequest('jtagDpidr', armJtagClock);
              dpv3 = payload.length === 8 && payload[0] === 1 && (payload[4]! & 1) === 1 &&
                (payload[5]! >>> 4) === 3;
            } catch (error) {
              if (error instanceof ProbeDiscoveryError) throw error;
            }
            let cpuid: number | undefined;
            try {
              cpuid = dpv3 ? await this.readAdiV6Cpuid(armJtagClock, true) : await readArmCpuid(armJtagClock);
            } catch (error) {
              if (error instanceof ProbeDiscoveryError) throw error;
            }
            return decodeTapOrDpIdentity(
              'ARM_CORTEX_M',
              ProbeXDebugTransportKind.ArmJtag,
              idcode,
              cpuid
            );
          }
        });
        if (found) return found;
      }
    }

    return null;
  }

  public async attachTransport(
    kind: ProbeXDebugTransportKind,
    clockHz: number,
    mode: 'debug' | 'passive' = 'debug'
  ): Promise<NonNullable<ProbeXDiscoveredSession['activeTransport']>> {
    this.assertSwoTargetIdle();
    if (this.lostCleanup) await this.drainLostScript();
    this.assertScriptIdle();
    this.validateLink(kind, clockHz);
    const wchTargetId = targetProfile(this.targetId).wch ? this.targetId : undefined;
    const meta = PROBEX_TRANSPORT_KIND_META[kind];
    if (!this.session?.transports.some((transport) => transport.kind === kind && transport.available)) {
      throw new Error(`ProbeX 不支持 ${meta.name}`);
    }
    if (this.session.activeTransport) await this.releaseTransport();
    if (this.session.targetLost || this.renewAfterRelease) await this.renewTargetSession();
    this.activeCoreIndex = meta.arch === 'ARM_CORTEX_M' ? cortexTargetAp(targetProfile(this.targetId)) : 0;
    this.rvCaps = { caps0: 0, caps1: 0 };
    let jtagFlags: number | undefined;
    let swdFlags: number | undefined;
    let swdDfpCaps: number[] | undefined;
    if (clockHz > 1_000_000 && (kind === ProbeXDebugTransportKind.ArmJtag || kind === ProbeXDebugTransportKind.ArmSwd)) {
      try {
        const { payload } = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.GET_DFP_CAPS);
        if (payload.length === 12 && payload[0] === 1 && !payload[2] && !payload[3]) {
          const caps = new DataView(payload.buffer, payload.byteOffset);
          if (kind === ProbeXDebugTransportKind.ArmSwd) {
            swdFlags = caps.getUint16(4, true);
            if ((swdFlags & 0x20) !== 0 && payload[1]! >= 2 && caps.getUint32(8, true))
              swdDfpCaps = Array.from(payload);
          } else jtagFlags = caps.getUint16(6, true);
        }
      } catch (error) {
        if (!(error instanceof ProbeXResponseError && error.frame.aux === ProbeXStatus.UNSUPPORTED_OPCODE)) throw error;
      }
    }
    let generation = 0;
    let idcodeOrDpidr: number;

    const scripted = meta.arch === 'ARM_CORTEX_M' && this.scriptAttach(kind, clockHz, this.activeCoreIndex, mode);
    if (scripted) {
      idcodeOrDpidr = await scripted;
    } else if (kind === ProbeXDebugTransportKind.ArmSwd) {
      const target = targetProfile(this.targetId).cortexEngine?.swdTargetSel;
      if (target !== undefined) {
        const res = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.EXECUTE_DAP_BATCH,
          buildSwdTargetSelect(clockHz, target));
        idcodeOrDpidr = parseSwdTargetSelect(res.payload, target);
      } else {
        const res = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.PROBE_SWD,
          buildArmProbeSwdPayload(clockHz));
        const parsed = parseArmProbeSwdResponse(res.payload);
        if (parsed.ack !== 1) throw Error('SWD probe was not acknowledged');
        idcodeOrDpidr = parsed.dpidr;
      }
      if (!(idcodeOrDpidr & 1) || idcodeOrDpidr === 0xffff_ffff) throw Error('Invalid SWD DPIDR');
      await this.powerUpSwd(clockHz);
    } else if (kind === ProbeXDebugTransportKind.ArmJtag) {
      const profile = targetProfile(this.targetId);
      const res = await this.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.ATTACH_JTAG,
        buildArmAttachJtagPayload(clockHz, profile.cortexEngine?.jtagBypassIrBits ?? profile.cortexM?.jtagBypassIrBits)
      );
      const parsed = parseArmAttachJtagResponse(res.payload);
      idcodeOrDpidr = parsed.idcode;
    } else {
      const cfgRes = await this.request(
        ProbeXTunnel.Control,
        ProbeXControlOp.CONFIGURE,
        buildConfigurePayload(kind, clockHz)
      );
      const cfg = parseConfigureResponse(cfgRes.payload);
      generation = cfg.generation;
      const requestedHz = clockHz;
      clockHz = cfg.clockHz;
      try {
        if (targetProfile(this.targetId).wch && (cfg.mode !== 0 || requestedHz !== clockHz || !supportsLink(wchLinks(this.targetId, this.session?.transports ?? []), {kind,clockHz})))
          throw Error('Unexpected WCH mode or clock');
        if (cfg.activeKind !== kind) throw new Error('ProbeX transport kind mismatch');
        const checkSelection = () => {
          if (wchTargetId !== (targetProfile(this.targetId).wch ? this.targetId : undefined))
            throw Error('WCH target changed');
        };
        checkSelection();
        idcodeOrDpidr = await this.discoverRiscv(kind, generation);
        checkSelection();
      } catch (error) {
        await this.releaseTransport().catch(() => undefined);
        throw error;
      }
    }

    const active = {
      kind,
      name: meta.name,
      arch: meta.arch,
      clockHz,
      generation,
      idcodeOrDpidr,
      jtagFlags,
      swdFlags,
      swdDfpCaps,
      ...(wchTargetId && {wchTargetId}),
      rv: meta.arch === 'RISCV_RV32' ? this.features : undefined,
    };
    if (this.session) {
      this.session = { ...this.session, targetLost: false, activeTransport: active };
      this.callbacks.onSessionUpdate(this.session);
    }
    return active;
  }

  /**
   * Connect Under Reset (rescuing targets in deep sleep / disabled SWD pins / hard-fault loops):
   *  - ARM Cortex-M: asserts nRST low -> attaches SWD/JTAG at safe clock -> sets DEMCR.VC_CORERESET
   *    (0xE000EDFC bit 0) -> releases nRST -> core halts cleanly on the Reset_Handler vector.
   *  - RISC-V: attaches JTAG/cJTAG -> triggers RESET_HART with haltreq=1.
   */
  public async connectUnderReset(
    kind: ProbeXDebugTransportKind,
    clockHz: number
  ): Promise<NonNullable<ProbeXDiscoveredSession['activeTransport']>> {
    this.assertSwoTargetIdle();
    if (targetProfile(this.targetId).wch) throw Error('WCH reset attach unavailable');
    const rec = this.session?.transports.find((t) => t.kind === kind && t.available);
    const safeClockHz =
      pickSupportedClockHz(transportFrequenciesHz(rec), Math.min(clockHz, 4_000_000)) ??
      Math.min(clockHz, 4_000_000);
    const meta = PROBEX_TRANSPORT_KIND_META[kind];

    if (meta.arch === 'ARM_CORTEX_M') {
      this.validateLink(kind, safeClockHz);
      if (this.session?.activeTransport) await this.releaseTransport();
      const resetPin = async (asserted: boolean) => {
        const { payload } = await this.request(
          ProbeXTunnel.ArmCoreSight, ProbeXArmOp.NRESET, Uint8Array.of(asserted ? 1 : 2),
        );
        if (payload.length !== 1 || payload[0] !== Number(asserted))
          throw Error('Unexpected nRST state');
      };
      try {
        let demcr: number | undefined;
        try {
          let active;
          try {
            await resetPin(true);
            active = await this.attachTransport(kind, safeClockHz);
            demcr = await this.armWord(0xe000edfc);
            await this.armWriteWord(0xe000edfc, demcr | 1);
          } finally {
            await resetPin(false);
          }
          await this.halt();
          return active;
        } finally {
          if (demcr !== undefined) await this.armWriteWord(0xe000edfc, demcr);
        }
      } catch (error) {
        if (this.session?.activeTransport) {
          try { await this.releaseTransport(); }
          catch (cleanup) {
            throw this.requireReconnect(new AggregateError([error, cleanup], 'Connect under reset cleanup failed'));
          }
        }
        throw error;
      }
    }

    const active = await this.attachTransport(kind, safeClockHz);
    await this.resetHalt();
    return active;
  }

  public async failTargetEntry(error: unknown): Promise<Error> {
    this.markTargetLost();
    try {
      if (this.lostCleanup) await this.drainLostScript();
    } catch (cleanup) {
      return new AggregateError([error, cleanup], String(error) + ' · AP cleanup failed: ' + String(cleanup));
    }
    return error instanceof Error ? error : Error(String(error));
  }

  markTargetLost() {
    if (!this.session || this.session.targetLost) return;
    this.cancelMonitor();
    this.forgetCortexPoints();
    if (this.swoRun) this.session = { ...this.session, reconnectRequired: true, streaming: false };
    this.session = { ...this.session, activeTransport: null, targetLost: true };
    this.retireLostScript();
    this.callbacks.onSessionUpdate(this.session);
  }

  public async releaseTransport(): Promise<void> {
    if (this.webStatusRead) {
      const active = this.session?.activeTransport;
      await this.webStatusRead;
      if (this.session?.activeTransport !== active) throw Error('Debug session changed during release');
    }
    this.assertScriptIdle();
    if (this.session?.reconnectRequired) throw Error('Disconnect and reconnect before continuing');
    if (this.transport instanceof ProbeXTauriUsbTransport) await this.transport.drainTemporaryRuns();
    if (this.session?.streaming) {
      await this.stopPeriodicSampling();
    }
    await this.readySession();
    if (this.nativeSession && this.transport instanceof ProbeXTauriUsbTransport) {
      await this.transport.sessionCommand('probex_session_update', {
        config: { release: true, points: [], watches: [], payload: 0 },
      });
      this.nativeSession = undefined;
      this.configKey = '';
    }
    await this.clearCortexDebugPoints();
    for (const key of this.rvTriggers.keys()) await this.removeRvTrigger(key);
    const active = this.session?.activeTransport;
    let restoreError: Error | undefined;
    if (active?.arch === 'ARM_CORTEX_M') {
      try { await this.restoreInspectionHalt(); }
      catch (error) { restoreError = Error('Restoring core execution failed. ' + String(error), { cause: error }); }
    }
    if (this.session?.activeTransport !== active || this.session?.reconnectRequired)
      throw restoreError ?? Error('Debug session changed during release');
    try {
      if (this.scriptTarget) {
        const apv2 = this.webScript.requiresExtendedAddress;
        await this.scriptDisconnect();
        if (apv2) this.renewAfterRelease = true;
      } else await this.request(ProbeXTunnel.Control, ProbeXControlOp.RELEASE);
    } catch (error) {
      if (restoreError) throw new AggregateError([restoreError, error], restoreError.message + ' · ' + String(error), { cause: error });
      throw error;
    }
    if (this.session) {
      this.session = { ...this.session, activeTransport: null, streaming: false };
      this.callbacks.onSessionUpdate(this.session);
    }
    if (restoreError) throw restoreError;
  }

  public stepSourceOver(elf: ParsedElfImage, currentPc: number, native = false, into = false) {
    const generation = this.haltGeneration;
    return stepSourceOver(this, () => generation !== this.haltGeneration, elf, currentPc, native, into);
  }

  public stepSourceOut(returnAddr: number, native = false, elf?: ParsedElfImage, pc?: number) {
    const generation = this.haltGeneration;
    return stepSourceOut(this, () => generation !== this.haltGeneration, returnAddr, native, elf, pc);
  }

  public async runToTemporaryBreakpoint(
    addr: number,
    tempToken: number,
    native = false
  ): Promise<StepResult> {
    const generation = this.haltGeneration;
    const session = this.session;
    const current = () => generation === this.haltGeneration && this.session === session;
    const check = () => { if (!current()) throw Error('Temporary run cancelled'); };
    const capture = (native || this.supportsCapture('runTo')) && await this.tryObCapture('runTo', addr);
    check();
    if (capture) return { pc: capture.registers[32], capture };
    if (capture === null) throw Error('Temporary run cancelled');
    if (this.rvTriggers.has('bp:' + tempToken)) throw Error('Temporary breakpoint token in use');
    await this.installBreakpoint(addr, tempToken);
    try {
      check();
      await this.resume(current);
      const deadline = performance.now() + 1200;
      while (performance.now() < deadline) {
        check();
        const st = await this.pollTargetHalted(16);
        check();
        if (st.halted) return { pc: st.pc };
        await new Promise(r => setTimeout(r, 4));
      }
      check();
      return await this.halt();
    } finally {
      if (this.session === session) await this.removeTemporaryBreakpoint(tempToken);
    }
  }

  private swoRun?: { stop: boolean; done: Promise<SwoRecording> };
  private swoPreview?: { target: SwoTarget | NativeCapture; display?: SwoTargetPreview };

  public async sendRawRequest(
    tunnelId: number,
    opcode: number,
    payload: Uint8Array,
    aux = 0
  ): Promise<ProbeXFrame> {
    if (this.swoRun) throw Error('Stop capture before sending raw frames');
    return this.request(tunnelId, opcode, payload, aux);
  }

  private idleSwoSession() {
    this.assertScriptIdle();
    if (this.session?.reconnectRequired) throw Error('Disconnect and reconnect before continuing');
    const active = this.session?.activeTransport;
    if (!this.session || active?.kind !== ProbeXDebugTransportKind.ArmSwd ||
        active.arch !== 'ARM_CORTEX_M' || this.session.streaming || this.swoRun)
      throw Error('SWO requires an idle SWD link on a supported target');
    return this.session;
  }

  private async exchangeSwo(active: ProbeXDiscoveredSession['activeTransport'], payload: Uint8Array) {
    // STOP and RELEASE must never target a replacement link, even if its ID matches.
    if (!active || this.session?.activeTransport !== active) throw Error('SWO session changed');
    try {
      const frame = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.SWO, payload);
      if (this.session?.activeTransport !== active) throw Error('SWO session changed');
      if (frame.flags !== ProbeXFlags.RESP) throw Error('Invalid SWO response flags');
      return frame.payload;
    } catch (e) {
      if (e instanceof ProbeXResponseError && e.frame.flags !== ProbeXFlags.RESP_ERROR)
        throw Error('Invalid SWO error response flags', { cause: e });
      if (payload[0] === 0 && e instanceof ProbeXResponseError &&
          [ProbeXStatus.UNSUPPORTED_OPCODE, ProbeXStatus.UNAVAILABLE].includes(e.frame.aux))
        throw Error('当前探针或固件不支持 SWO', { cause: e });
      throw e;
    }
  }

  public async swoCapabilities() {
    this.swoPreview = undefined;
    const active = this.idleSwoSession().activeTransport;
    const caps = await readSwoCapabilities(payload => this.exchangeSwo(active, payload));
    if (this.session?.activeTransport !== active) throw Error('SWO session changed');
    return caps;
  }

  public async previewSwoTarget(baud: number, traceClockHz: number, signal?: AbortSignal, memory?: SramWindow) {
    signal?.throwIfAborted();
    this.swoPreview = undefined;
    const active = this.idleSwoSession().activeTransport;
    const chip = this.targetId;
    const profile = nativeSwoProfile(chip);
    const current = () => this.session?.activeTransport === active && !this.session?.reconnectRequired &&
      !this.session?.targetLost && this.targetId === chip && this.armAp() === (profile?.ap ?? 0) && !this.programmingLoader;
    if (!current() || !canConfigureSwoTarget(chip)) throw Error('Unsupported SWO target or AP');
    if (profile) {
      const usb = this.transport;
      const sessionId = this.getDesktopSessionId();
      if (!active || !sessionId || !(usb instanceof ProbeXTauriUsbTransport)) throw Error('SWO setup requires desktop USB');
      const window = resolveSwoMemory(chip, this.armAp(), memory);
      const verify = () => {
        signal?.throwIfAborted();
        if (!current() || this.getDesktopSessionId() !== sessionId || this.watchTraceInUse())
          throw Error('SWO trace unavailable or session changed');
      };
      const target: NativeCapture = async (ms, stop, receive) => {
        verify();
        return captureNativeSwo(usb, baud, profile.source(traceClockHz), active.clockHz, window, ms, stop, receive);
      };
      this.swoPreview = { target };
      signal?.addEventListener('abort', () => {
        if (this.swoPreview?.target === target) this.swoPreview = undefined;
      }, { once: true });
      verify();
      const caps = await readSwoCapabilities(payload => this.exchangeSwo(active, payload));
      const display = await profile.preview(baud, traceClockHz, caps, address => {
        verify();
        return this.armWord(address);
      }, selection => {
        verify();
        return usb.sessionCommand('swo_dfp_preview', { selection, baud, hz: active.clockHz });
      });
      verify();
      if (this.swoPreview?.target !== target || this.session?.streaming) throw Error('SWO preview expired');
      this.swoPreview.display = display;
      return display;
    }
    const target = new SwoTarget({
      current,
      traceInUse: () => this.watchTraceInUse(),
      read: address => this.armWord(address),
      write: (address, value) => this.writeSwoWord(address, value),
    });
    this.swoPreview = { target };
    signal?.addEventListener('abort', () => {
      // A delayed file dialog can close after another preview has taken over.
      if (this.swoPreview?.target === target) this.swoPreview = undefined;
    }, { once: true });
    const caps = await readSwoCapabilities(payload => this.exchangeSwo(active, payload));
    const display = await target.preview(baud, traceClockHz, caps);
    if (this.swoPreview?.target !== target || !current() || this.session?.streaming)
      throw Error('SWO preview expired');
    this.swoPreview.display = display;
    return display;
  }

  public async recordSwo(
    baud: number, ms: number, signal: AbortSignal, receive?: SwoSink, preview?: SwoTargetPreview, memory?: SramWindow,
  ) {
    const stopped = this.rtt.stopAuto();
    if (stopped) await stopped;
    const approval = this.swoPreview;
    if (!preview || approval?.display === preview) this.swoPreview = undefined;
    const session = this.idleSwoSession();
    const active = session.activeTransport;
    const target = preview && approval?.display === preview ? approval.target : undefined;
    if (preview && (!target || preview.plan.baud.requested_baud !== baud))
      throw Error('SWO preview expired. Preview and confirm again.');
    let passive: NativeCapture | undefined;
    if (memory) {
      const usb = this.transport;
      if (preview || !active || !(usb instanceof ProbeXTauriUsbTransport) || !this.getDesktopSessionId() ||
          session.targetLost || this.programmingLoader) throw Error('SWO memory capture unavailable');
      const window = resolveSwoMemory(this.targetId, this.armAp(), memory);
      passive = (duration, cancel, sink) => captureNativeSwo(usb, baud, { kind: 'passive' }, active.clockHz,
        window, duration, cancel, sink);
    }
    this.cancelMonitor();
    this.swoTargetActive = !!target || !!passive;
    const stop = (): boolean => signal.aborted || !!this.swoRun?.stop || this.session?.activeTransport !== active;
    const run = {
      stop: false,
      done: passive ? passive(ms, stop, receive) : typeof target === 'function' ? target(ms, stop, receive)
        : captureSwo(payload => this.exchangeSwo(active, payload), baud, ms, stop, receive, target),
    };
    this.swoRun = run;
    this.session = { ...session, streaming: true };
    this.callbacks.onSessionUpdate(this.session);
    try {
      return await run.done;
    } catch (error) {
      if ((error instanceof SwoOwnershipError || error instanceof SwoRestoreError) && this.session?.activeTransport === active)
        this.markReconnectRequired();
      throw error;
    } finally {
      if (this.swoRun === run) {
        this.swoRun = undefined;
        this.swoTargetActive = false;
        if (this.session && this.session.activeTransport === active) {
          this.session = { ...this.session, streaming: false };
          this.callbacks.onSessionUpdate(this.session);
        }
      }
    }
  }

  private systemView?: { stop: boolean; done: Promise<void> };

  public startSystemView(ctrl: number, receive: (data: Uint8Array, channel:number)=>void) {
    if(!this.session?.activeTransport || this.session.streaming || !['tauri-usb', 'webusb'].includes(this.session.link))
      throw Error('SystemView 需要 USB 连接且无其他采集任务');
    const rv = this.session.activeTransport.rv;
    if (!rv?.rttRead || !rv.rttWrite) throw Error('SystemView 需要 RTT 上下行能力');
    const stream={stop:false,done:Promise.resolve()};
    this.cancelMonitor();
    this.systemView=stream;
    this.session={...this.session,streaming:true};
    this.callbacks.onSessionUpdate(this.session);
    stream.done=this.rtt.readSystemView(ctrl,receive,()=>stream.stop).catch(error=>{
      this.callbacks.onSamplingError?.(String(error));
    }).finally(()=>{
      this.systemView=undefined;
      if(this.session)this.session={...this.session,streaming:false};
      this.callbacks.onSessionUpdate(this.session);
    });
  }

  protected handleStreamFrame(frame: ProbeXFrame, raw: Uint8Array) {
    this.capture.handleStreamFrame(frame, raw);
  }

  protected resetPeriodicStream() {
    this.swoRun = undefined;
    this.swoPreview = undefined;
    this.swoTargetActive = false;
    this.capture.resetStream();
  }

  protected samplingFailed(message: string) {
    this.capture.samplingFailed(message);
  }

  public startPeriodicSampling(...args: Parameters<PeriodicCapture['startPeriodicSampling']>) {
    const stopped = this.rtt.stopAuto();
    return stopped ? stopped.then(() => this.capture.startPeriodicSampling(...args))
      : this.capture.startPeriodicSampling(...args);
  }

  public async stopPeriodicSampling(): Promise<void> {
    if (this.swoRun) {
      this.swoRun.stop = true;
      await this.swoRun.done;
      return;
    }
    if (this.systemView) {
      this.systemView.stop = true;
      return this.systemView.done;
    }
    return this.capture.stopPeriodicSampling();
  }

  protected rvRttBuffer(...args: Parameters<RttChannel['rvRttBuffer']>) {
    return this.rtt.rvRttBuffer(...args);
  }

  public startRttAuto(...args: Parameters<RttChannel['startAuto']>) {
    return this.rtt.startAuto(...args);
  }

  public pollRttUp(...args: Parameters<RttChannel['pollRttUp']>) {
    return this.rtt.pollRttUp(...args);
  }

  public writeRttDown(...args: Parameters<RttChannel['writeRttDown']>) {
    return this.rtt.writeRttDown(...args);
  }

  public getActiveStreamTag(): number | null {
    return this.capture.activeStreamTag;
  }

  // Never halt or resume the peer implicitly. Restore selection even on rejection.
  async checkWchPeer(guard: () => void) {
    const p = targetProfile(this.targetId).wch;
    if (p?.mode !== 'shared') throw Error('Expected shared WCH target');
    const active = this.session?.activeTransport;
    const peer = 1-p.hart;
    guard();
    const restoreSelection = async () => {
      guard();
      try {
        const state = await this.selectHart(p.hart);
        guard();
        if (!state.halted || (await this.readRv32Registers([0xf14]))[0] !== p.hart)
          throw Error('WCH selected hart not halted');
      } catch (error) {
        if (active && this.session?.activeTransport === active) this.markTargetLost();
        throw error;
      }
    };
    try {
      const state = await this.selectHart(peer);
      guard();
      if (!state.halted || (await this.readRv32Registers([0xf14]))[0] !== peer)
        throw Error('Shared WCH memory requires the other hart to be halted');
    } finally {
      await restoreSelection();
    }
    guard();
  }

  private async selectHart(idx: number) {
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, idx, true);
    const res = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.SELECT_HART, payload);
    const state = parseRiscvHartStatusResponse(res.payload);
    if (state.hartIndex !== idx || (state.flags & 0x0c) || state.halted === state.running) throw new Error(`Hart ${idx} unavailable`);
    return state;
  }

  public getActiveCoreIndex(): number {
    return this.activeCoreIndex;
  }

  /**
   * Switches active CoreSight MEM-AP index (ARM dual-core e.g. AP0 M7 / AP3 M4)
   * or RISC-V Debug Module Hart index (dmcontrol.hartsel).
   */
  public async selectTargetCore(apOrHartIndex: number, preserveRunning = false, verifySelection = false) {
    this.assertSwoTargetIdle();
    this.assertScriptIdle();
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    const profile = targetProfile(this.targetId);
    const allowedCores = profile.cores?.length
      ? profile.cores.map(([id]) => id)
      : [profile.cortexEngine?.ap ?? profile.wch?.hart ?? 0];
    if (!Number.isInteger(apOrHartIndex) || apOrHartIndex < 0 || apOrHartIndex > 255 ||
        !allowedCores.includes(apOrHartIndex)) throw Error('Invalid core index');
    const stopped = this.rtt.stopAuto();
    if (stopped) await stopped;
    if (this.session?.activeTransport !== active) throw Error('Core selection session changed');
    const idx = apOrHartIndex;
    let state: ReturnType<typeof parseRiscvHartStatusResponse> | undefined;

    if (active.arch === 'ARM_CORTEX_M') {
      if (this.session?.streaming) throw Error('切换内核前请先停止周期采样');
      const previous = this.armAp();
      const chip = this.targetId;
      const current = () => this.session?.activeTransport === active && !this.session.reconnectRequired &&
        this.targetId === chip && this.isConnected() && this.armAp() === previous;
      const scripted = !!this.scriptTarget;
      if (scripted && idx === previous) return;
      if (!current() || (scripted && this.scriptTarget !== chip)) throw Error('Cortex-M target changed. Reattach first.');
      if (idx !== previous) {
        // A breakpoint can have stopped the outgoing core since the last UI poll.
        if (preserveRunning) await this.haltForInspection();
        await this.clearCortexDebugPoints();
        await this.restoreInspectionHalt();
      }
      if (!current()) throw Error('Cortex-M session changed before selection');
      if (scripted) await this.scriptDisconnect();
      let rawSelect = false;
      const select = async (ap: number) => {
        if (!current()) throw Error('Cortex-M session changed during core selection');
        if (scripted) {
          const result = this.scriptAttach(active.kind, active.clockHz, ap);
          if (!result) throw Error('Missing Cortex-M script profile');
          if (await result !== active.idcodeOrDpidr) {
            if (current()) this.markReconnectRequired('Cortex-M debug port changed. Reattach first.');
            throw Error('Cortex-M debug port changed');
          }
        } else {
          const engine = this.desktopCortexDebug<Record<string, unknown>>('select_ap', { ap });
          if (engine) await engine;
          else {
            rawSelect = true;
            const reply = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.TRANSFER_SWD,
              buildArmDpSelectPayload(active.clockHz, ap));
            checkArmDpWriteReceipt(reply.payload);
            if (!verifySelection) return;
          }
        }
        if (!current()) throw Error('Cortex-M session changed before status');
        await this.checkArmPort(ap);
      };
      try {
        await select(idx);
        if (!current()) throw Error('Cortex-M session changed after selection');
      } catch (error) {
        if (!current()) throw error;
        if (rawSelect && !verifySelection) {
          // Raw APSEL callers do not request a second wire transaction.
          throw error;
        }
        try {
          if (this.scriptTarget) await this.scriptDisconnect();
          await select(previous);
          if (!current()) throw Error('Cortex-M session changed during rollback', { cause: error });
        } catch (rollback) {
          const failure = new AggregateError([error, rollback], 'Core selection rollback failed', { cause: rollback });
          if (this.session?.activeTransport !== active) throw failure;
          throw this.requireReconnect(failure);
        }
        throw error;
      }
    } else {
      if (this.session?.streaming) throw new Error('切换 hart 前请先停止周期采样');
      if (this.hasRvTriggers()) throw new Error('切换 hart 前请先移除硬件断点');
      state = await this.selectHart(idx);
    }
    this.activeCoreIndex = idx;

    this.callbacks.onWireLog({
      direction: 'SYS',
      raw: `CORE_SEL #${idx}`,
      summary: `Switched active ${active.arch === 'ARM_CORTEX_M' ? 'CoreSight AP' : 'RISC-V Hart'} -> #${idx}`,
    });
    return state;
  }

  /**
   * Configures ARM CoreSight DEMCR.TRCENA + TPIU (Async NRZ SWO) + ITM stimulus ports.
   */
  public async configureSwo(
    cpuClockHz: number,
    swoBaudHz: number,
    portMask = 0xffffffff
  ): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active || active.arch !== 'ARM_CORTEX_M' || !supportsSwo(this.targetId,active.arch)) {
      throw new Error('所选设备或调试接口不支持 SWO/ITM。');
    }
    const writeWord = async (addr: number, val: number) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, val >>> 0, true);
      await this.writeMemory(addr >>> 0, b);
    };
    const prescaler = Math.max(0, Math.round(cpuClockHz / Math.max(1000, swoBaudHz)) - 1);
    // 1. Enable trace block: DEMCR.TRCENA (bit 24)
    const demcrBytes = await this.readMemory(0xe000edfc, 4);
    const curDemcr = new DataView(demcrBytes.buffer, demcrBytes.byteOffset, 4).getUint32(0, true);
    await writeWord(0xe000edfc, (curDemcr | 0x01000000) >>> 0);
    this.retainSwoTrace();
    // 2. TPIU Async Clock Prescaler & Selected Pin Protocol (2 = NRZ UART)
    await writeWord(0xe0040010, prescaler);
    await writeWord(0xe00400f0, 0x00000002);
    // 3. Unlock ITM & Enable ITM + DWT + Stimulus ports
    await writeWord(0xe0000fb0, 0xc5acce55);
    await writeWord(0xe0000e80, 0x0001000d); // ITMENA | SYNCENA | DWTENA | TraceBusID=1
    await writeWord(0xe0000e40, 0x0000000f); // ITM_TPR unprivileged access
    await writeWord(0xe0000e00, portMask >>> 0); // ITM_TER
  }

  /**
   * Drives a ProbeX GPIO Tunnel (0x12) pin (e.g. nRST, BOOT0, PWR_EN, AUX0).
   */
  public async setGpioPin(pin: number, high: boolean): Promise<void> {
    this.assertSwoTargetIdle();
    const payload = new Uint8Array([pin & 0xff, high ? 1 : 0]);
    try {
      await this.request(ProbeXTunnel.Gpio, 0x02, payload);
    } catch {
      // Log gracefully if firmware build does not expose GPIO tunnel
      this.callbacks.onWireLog({
        direction: 'SYS',
        raw: `GPIO[${pin}]=${high ? 1 : 0}`,
        summary: `GPIO Tunnel (0x12) pin ${pin} -> ${high ? 'HIGH' : 'LOW'}`,
      });
    }
  }
}
