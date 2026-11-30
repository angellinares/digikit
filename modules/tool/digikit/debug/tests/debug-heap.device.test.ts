import { withHeapMonitor } from '@digi/dk-session';
import { expect, test } from 'vitest';
import { devicesOf } from '@digi/regression/runtime/devices.ts';
import { emulatorSetHas } from '@digi/test-support';
import { installWithDebug } from '@digi/regression/runtime/debug-install.ts';
import { patchkit } from '@digi/regression/runtime/patchkit.ts';
import { expectRuntimeReady } from '@digi/regression/runtime/ready.ts';
import { runtimeSuite } from '@digi/regression/runtime/runtime-tests.ts';

/**
 * The heap monitor on the firmware: switched on through LOGCFG, it logs the firmware heap (core/health's walk through `dk_debug_heap`: free above 0, the largest block within it)
 * and, switched off, logs nothing more (what is a host test: the sampling rate and the change test, `test_debug_module.py`; the figure mapping, `health/tests.rs`; here that the
 * firmware heap walk answers). It is its own file because the other observers of the debug module need the SHARC devices; this one needs only the firmware's allocator and asks for no DSP, so every device whose image carries core/health runs it, on the cheapest boot it supports.
 */
runtimeSuite('debug heap monitor', {
    devices: devicesOf((device) => emulatorSetHas(device, 'core/health')),
    setup: async (rt) => {
      await expectRuntimeReady(rt.session, patchkit);
      await installWithDebug(rt);
    },
  }, (runtime) => {
  test('the heap monitor logs the firmware heap while on and nothing once off', async () => {
    const rt = await runtime();
    const { dk, session } = rt;
    let events = await rt.listen();
    const source = {
      listen: async () => {
        events = await rt.listen();
      },
      until: (...args: Parameters<typeof events.until>) => events.until(...args),
    };
    const first = await withHeapMonitor(dk, source, async (sample) => {
      expect(sample.free, 'the heap has free bytes').toBeGreaterThan(0);
      expect(sample.largest, 'the largest block is within the free bytes').toBeLessThanOrEqual(sample.free);
      expect(sample.bad, 'the free lists look sound').toBe(false);
      expect(await dk.setHeapMonitor(false)).toBe(false);
      events = await rt.listen(); // from the newest event: only what comes after the switch-off
      expect(await events.tryUntil('HEAP_CHANGED', undefined, { withinMs: 3000 }), 'no heap event once off').toBeNull();
      return sample;
    });
    expect(first.free).toBeGreaterThan(0);
    expect(await dk.heapMonitor(), 'the switch is back to what it was').toBe(false);
    await session.expectNoFault('heap monitor');
  });
});
