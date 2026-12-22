// SPDX-License-Identifier: BSD-3-Clause
import { wchLinks } from '../engine/wch';
import { useEffect, useMemo, useState } from 'react';
import { syncBuiltinTransport } from '../engine/cortexEngine';
import { targetProfile } from '../engine/targetProfile';
import { supportedTarget, supportsTransport } from '../engine/platform';
import { defaultArmClockHz, pickSupportedClockHz, preferredLink, rememberLink, resolveProbeLink, transportFrequenciesHz } from '../engine/attachPreference';
import { mapChipDefaultTransport } from '../engine/chipDatabase';
import { PROBEX_TRANSPORT_KIND_META, formatHzShort, ProbeXDebugTransportKind } from '../engine/probexProtocol';
import { useSessionStore } from '../stores/useSessionStore';
import { useWorkspaceText } from '../i18n';
import { Select } from '../ui';
import { TargetSelect } from './TargetPicker';

export function useLinkSettings() {
  const selectedChipId = useSessionStore(s => s.selectedChipId);
  const selectedChip = supportedTarget(selectedChipId);
  const probexSession = useSessionStore(s => s.probexSession);
  const connecting = useSessionStore(s => s.probe.status === 'connecting');
  const serial = useSessionStore(s => s.selectedProbeSerial);
  const probedTransports = useSessionStore(s => s.probeTransportsBySerial[s.selectedProbeSerial]);
  const saved = useSessionStore(s => s.savedAttach);
  const engine = targetProfile(selectedChipId).cortexEngine;
  const [, refresh] = useState(0);
  const refreshable = engine?.builtin && !probexSession && !connecting;
  useEffect(() => {
    if (!refreshable) return;
    let current = true;
    void syncBuiltinTransport(selectedChipId).then(() => {
      if (current) refresh(n => n + 1);
    }, () => { /* Keep the saved selection if the catalog is unavailable. */ });
    return () => { current = false; };
  }, [refreshable, selectedChipId]);
  const preference = preferredLink(serial, selectedChipId, saved);
  const preselect = !probexSession && !!serial && !!selectedChip;
  const records = probexSession?.transports ?? probedTransports;
  const knownTransports = useMemo(() => records && targetProfile(selectedChipId).wch
    ? wchLinks(selectedChipId, records) : records, [records, selectedChipId]);
  // Only an attached session has unapplied edits. Disconnected selectors share
  // the probe/target preference synchronously, even when switching probes rapidly.
  const [draft, setDraft] = useState<{ kind: ProbeXDebugTransportKind; clockHz: number }>();
  const active = probexSession?.activeTransport;
  useEffect(() => setDraft(undefined), [active, knownTransports, serial, selectedChipId]);
  const resolved = knownTransports && resolveProbeLink(selectedChipId, knownTransports, preference);
  const selected = (probexSession && draft) || active || resolved || preference;
  const selectedKind = selected?.kind ?? (selectedChip ? mapChipDefaultTransport(selectedChip) :
    ProbeXDebugTransportKind.RiscvJtag);
  const activeTransportRecord = knownTransports?.find(t =>
    t.kind === selectedKind && supportsTransport(selectedChipId, t.kind)) ?? null;
  const freqChoices = transportFrequenciesHz(activeTransportRecord);
  const requestedHz = selected?.clockHz ?? selectedChip?.defaultClockHz ?? 10_000_000;
  const selectedFreqHz = pickSupportedClockHz(freqChoices, requestedHz) ?? requestedHz;

  const choose = (kind: ProbeXDebugTransportKind, clockHz: number) => {
    if (connecting) return;
    if (kind !== selectedKind && selectedChip?.arch === 'ARM_CORTEX_M') {
      const rates = transportFrequenciesHz(knownTransports?.find(t => t.kind === kind));
      clockHz = defaultArmClockHz(rates, selectedChip.defaultClockHz) ?? selectedChip.defaultClockHz;
    }
    if (preselect) {
      const savedAttach = { serial, chip: selectedChipId, kind, clockHz };
      rememberLink(savedAttach);
      useSessionStore.setState({ savedAttach });
    } else if (probexSession) {
      setDraft({ kind, clockHz });
    }
  };

  const choices = knownTransports?.filter(t => transportFrequenciesHz(t).length && supportsTransport(selectedChipId, t.kind)) ??
    Object.entries(PROBEX_TRANSPORT_KIND_META).filter(([kind]) => supportsTransport(selectedChipId, Number(kind)))
      .map(([kind, meta]) => ({ kind: Number(kind), name: meta.name }));

  const transports = choices.map(t => t.kind === ProbeXDebugTransportKind.ArmJtag && engine?.jtag === null
    ? { ...t, name: t.name + ' (?)' } : t);
  const needsChoice = transports.length > 0 && !transports.some(t => t.kind === selectedKind);
  return { selectedKind, selectedFreqHz, choose, transports, freqChoices, needsChoice,
    activeTransportRecord, preselect, preference, connecting };
}

export function ConnectionSettings() {
  const tr = useWorkspaceText();
  const target = useSessionStore(s => s.selectedChipId);
  const setTarget = useSessionStore(s => s.setSelectedChipId);
  const locked = useSessionStore(s => s.isFlashing || !!s.probexSession);
  const { selectedKind, selectedFreqHz, choose, transports, freqChoices, needsChoice, preselect, connecting } = useLinkSettings();
  const disabled = locked || connecting || !preselect;
  const hasFreqs = freqChoices.length > 0;
  return <>
    <TargetSelect value={target} onChange={setTarget} disabled={locked || connecting} />
    <Select className="max-w-[128px]" aria-label={tr('调试接口')} value={needsChoice ? '' : selectedKind}
      disabled={disabled || (!needsChoice && transports.length < 2)} onChange={e => choose(Number(e.target.value), selectedFreqHz)}>
      {needsChoice && <option value="" disabled>{tr('调试接口')}</option>}
      {!transports.length && <option>{tr('调试接口')}</option>}
      {transports.map(t => <option key={t.kind} value={t.kind}>{t.name}</option>)}
    </Select>
    <Select className="max-w-[112px]" aria-label={tr('调试时钟频率')} value={target && hasFreqs ? selectedFreqHz : ''}
      disabled={disabled || !hasFreqs} onChange={e => choose(selectedKind, Number(e.target.value))}>
      {(!target || !hasFreqs) && <option value="">{tr('调试时钟')}</option>}
      {freqChoices.map(hz => <option key={hz} value={hz}>{formatHzShort(hz)}</option>)}
    </Select>
  </>;
}
