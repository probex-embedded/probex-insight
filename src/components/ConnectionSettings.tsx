// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useMemo, useState } from 'react';
import { supportedTarget, supportsTransport } from '../engine/platform';
import { pickSupportedClockHz, preferredLink, rememberLink, transportFrequenciesHz } from '../engine/attachPreference';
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
  const [selectedKind, setSelectedKind] = useState<ProbeXDebugTransportKind>(() =>
    ProbeXDebugTransportKind.RiscvJtag,
  );
  const [selectedFreqHz, setSelectedFreqHz] = useState<number>(10_000_000);
  const serial = useSessionStore(s => s.selectedProbeSerial);
  const probedTransports = useSessionStore(s => s.probeTransportsBySerial[s.selectedProbeSerial]);
  const saved = useSessionStore(s => s.savedAttach);
  const preference = useMemo(() => preferredLink(serial, selectedChipId, saved), [serial, selectedChipId, saved]);
  const preselect = !probexSession && !!serial && !!selectedChip;
  const knownTransports = probexSession?.transports ?? probedTransports;
  const choose = (kind: ProbeXDebugTransportKind, clockHz: number) => {
    setSelectedKind(kind);
    setSelectedFreqHz(clockHz);
    if (preselect && !connecting) {
      const savedAttach = { serial, chip: selectedChipId, kind, clockHz };
      rememberLink(savedAttach);
      useSessionStore.setState({ savedAttach });
    }
  };

  // Use only the explicit target and the probe-specific preference.
  useEffect(() => {
    if (probexSession?.activeTransport) {
      setSelectedKind(probexSession.activeTransport.kind);
      setSelectedFreqHz(probexSession.activeTransport.clockHz);
      return;
    }
    const preferred = preference?.kind ?? (selectedChip ? mapChipDefaultTransport(selectedChip) :
      ProbeXDebugTransportKind.RiscvJtag);
    const available = knownTransports?.filter(t => t.available && supportsTransport(selectedChipId, t.kind));
    setSelectedKind(available?.find(t => t.kind === preferred)?.kind ?? available?.[0]?.kind ?? preferred);
    setSelectedFreqHz(preference?.clockHz ?? selectedChip?.defaultClockHz ?? 10_000_000);
  }, [selectedChipId, selectedChip, preference, probexSession?.activeTransport, knownTransports]);

  const activeTransportRecord = useMemo(() => {
    return knownTransports?.find((t) => t.kind === selectedKind && supportsTransport(selectedChipId, t.kind)) ?? null;
  }, [knownTransports, selectedKind, selectedChipId]);

  const freqChoices = useMemo(() => transportFrequenciesHz(activeTransportRecord), [activeTransportRecord]);

  useEffect(() => {
    if (!freqChoices.length || freqChoices.includes(selectedFreqHz)) return;
    const preferred = pickSupportedClockHz(freqChoices, selectedFreqHz);
    if (preferred !== undefined) setSelectedFreqHz(preferred);
  }, [freqChoices, selectedFreqHz]);

  const transports = knownTransports?.filter(t => t.available && supportsTransport(selectedChipId, t.kind)) ??
    Object.entries(PROBEX_TRANSPORT_KIND_META).filter(([kind]) => supportsTransport(selectedChipId, Number(kind)))
      .map(([kind, meta]) => ({ kind: Number(kind), name: meta.name }));

  return { selectedKind, selectedFreqHz, choose, transports, freqChoices,
    activeTransportRecord, preselect, preference, connecting };
}

export function ConnectionSettings() {
  const tr = useWorkspaceText();
  const target = useSessionStore(s => s.selectedChipId);
  const setTarget = useSessionStore(s => s.setSelectedChipId);
  const locked = useSessionStore(s => s.isFlashing || !!s.probexSession);
  const { selectedKind, selectedFreqHz, choose, transports, freqChoices, preselect, connecting } = useLinkSettings();
  const disabled = locked || connecting || !preselect;
  const hasFreqs = freqChoices.length > 0;
  return <>
    <TargetSelect value={target} onChange={setTarget} disabled={locked || connecting} />
    <Select className="max-w-[128px]" aria-label={tr('调试接口')} value={selectedKind}
      disabled={disabled || transports.length < 2} onChange={e => choose(Number(e.target.value), selectedFreqHz)}>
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
