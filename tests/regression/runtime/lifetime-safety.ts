import { type Device } from '@digi/test-support';
import { expect } from 'vitest';
import { record } from './artifacts.ts';
import { type RuntimeClaims } from './runtime-claims.ts';
import { runtimeSafety, type SafetyPolicy } from './write-safety.ts';

/** After the owned emulators exit: every watch log and exported overlay meets the safety policy of the card's services. One call site for every session kind. */
export function expectLifetimeSafety(run: {
  device: Device;
  watchOutput: string;
  overlays: string[];
  epochs: Set<number>;
  artifacts: string;
  policy: SafetyPolicy;
  cardServices: Iterable<string>;
  claims: RuntimeClaims;
}) {
  const { device, watchOutput, overlays, epochs, artifacts, policy, cardServices, claims } = run;
  const report = runtimeSafety(device, watchOutput, overlays, epochs.size, policy, [], [...cardServices], claims.all());
  record(artifacts, 'lifetime-safety', report);
  expectSafetyReport(report);
}

/** The pass check of a recorded report. */
export function expectSafetyReport(report: { pass: boolean }) {
  expect(report.pass, 'every emulator and exported overlay meets the write-safety policy').toBe(true);
}
