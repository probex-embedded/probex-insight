// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { importedCortexTargets, pruneImportedCortexTargets, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { supportedTarget, supportsTransport } from '../src/engine/platform';
import { targetProfile } from '../src/engine/targetProfile';
import type { CortexCatalogDevice } from '../src/engine/cortexEngine';
import { useSessionStore } from '../src/stores/useSessionStore';
import { ProbeXDebugTransportKind as Link } from '../src/engine/protocol/frame';

test('a selected DFP device participates in target lookup and engine routing', () => {
  const target = registerImportedCortexTarget('a'.repeat(64), {
    vendor: 'Example',
    family: 'Demo',
    name: 'DEMO123',
    core: 'Cortex-M4',
    processor: 'CM4',
    jtagDebug: false,
    ap: 0,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: true,
    hasDfpFlash: false,
  });
  assert.equal(supportedTarget(target.id)?.name, 'DEMO123');
  assert.equal(targetProfile(target.id).cortexEngine?.packId, 'a'.repeat(64));
  assert.equal(targetProfile(target.id).cortexEngine?.deviceName, 'DEMO123');
  assert.equal(supportsTransport(target.id, Link.ArmSwd), true);
  assert.equal(supportsTransport(target.id, Link.ArmJtag), false);
});

test('stale imported targets are pruned when a DFP pack is removed', () => {
  const device: CortexCatalogDevice = {
    vendor: 'Example',
    family: 'Demo',
    name: 'PRUNE_ME',
    core: 'Cortex-M4',
    processor: 'CM4',
    jtagDebug: false,
    ap: 0,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: false,
    hasDfpFlash: false,
  };
  const target = registerImportedCortexTarget('b'.repeat(64), device);
  assert.equal(pruneImportedCortexTargets(['c'.repeat(64)]), true);
  assert.equal(importedCortexTargets().some((entry) => entry.id === target.id), false);
});

test('cortex query dialog resolves a cancellation once and clears state', () => {
  const resolved: Array<number | null> = [];
  useSessionStore.getState().setCortexQuery({
    query: {
      id: 9,
      kind: 'choices',
      message: 'Choose clock',
      choices: [1, 2],
      defaultValue: 1,
      deadlineMs: Date.now() + 1000,
    },
    resolve: (value) => resolved.push(value),
  });
  useSessionStore.getState().answerCortexQueryDialog(null);
  useSessionStore.getState().answerCortexQueryDialog(2);
  assert.deepEqual(resolved, [null]);
  assert.equal(useSessionStore.getState().cortexQuery, null);
});
