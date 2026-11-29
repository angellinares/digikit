// The small `KEY=VALUE` and address specs of the wb profile commands (wb_prof.mjs): pure parsers, `fail` stops the command.

/** ADDR as `cpu:number` or a bare number on `defaultCpu`: `{ cpu, addr }`. A number is decimal or 0x hex. */
export function parseAddr(text, defaultCpu, fail) {
  const [cpu, num] = text.includes(':') ? text.split(':') : [defaultCpu, text];
  if (cpu !== 'cf' && cpu !== 'sharc') fail(`bad CPU in ${text} (cf or sharc)`);
  const addr = Number(num);
  if (num.trim() === '' || !Number.isSafeInteger(addr) || addr < 0) fail(`bad address ${text}`);
  return { cpu, addr };
}

/** `ID=HEX` (the `0x` is optional): `[id, number]`. */
export function hexPair(spec, what, fail) {
  const at = spec.indexOf('=');
  if (at < 0) fail(`${what} ID=HEX`);
  return [spec.slice(0, at), Number(`0x${spec.slice(at + 1).replace(/^0x/, '')}`)];
}

/** `ID=MODULE.dkm:DSP.dko.json` of `--analyse`: `[id, dkm, dko]`. */
export function analyseSpec(spec, fail) {
  const at = spec.indexOf('=');
  const [dkm, dko] = (at < 0 ? '' : spec.slice(at + 1)).split(':');
  if (at < 0 || !dkm || !dko) fail('--analyse ID=MODULE.dkm:DSP.dko.json');
  return [spec.slice(0, at), dkm, dko];
}
