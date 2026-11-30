/**
 * `DIGI_REPLAY` gives a test a fake daemon instead of an emulator, and only `runtimeTests` and `runtimeSuite` (tests/regression/runtime/runtime-tests.ts)
 * do that: under replay they never start a session. Every other way into a test starts one with `Session.start`, so a start while `DIGI_REPLAY` is set
 * is a test of a kind that replay does not cover, and it would run live and look like a replay. It fails here instead.
 */
export function refuseLiveStartUnderReplay(
  options: { device: string; dsp?: string; runtime?: unknown },
  env: Record<string, string | undefined> = process.env,
): void {
  const replay = env.DIGI_REPLAY;
  if (replay === undefined || replay === '') return;
  const kind = `${options.runtime ? 'patched runtime' : 'stock firmware'} session on ${options.device}${options.dsp ? ` (dsp ${options.dsp})` : ''}`;
  throw new Error(
    `DIGI_REPLAY=${replay} is set but this test starts a live ${kind}: replay serves only runtimeTests and runtimeSuite, ` +
      `every other kind of test would run on the emulator and pass or fail as a live run (docs/TESTING.md "Semantic traces", Limits). ` +
      `Unset DIGI_REPLAY, or run a test that uses runtimeTests or runtimeSuite.`,
  );
}
