// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { supportedTarget, supportsTransport } from '../src/engine/platform';
import { targetProfile } from '../src/engine/targetProfile';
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
