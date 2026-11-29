import { describe, expect, it } from 'vitest';
import { analyseSpec, hexPair, parseAddr } from '../wb_specs.mjs';

// `fail` stops the command: here it throws, so a refusal is visible
const fail = (msg) => {
  throw new Error(msg);
};

describe('parseAddr', () => {
  it('takes the default CPU for a bare number, decimal or hex', () => {
    expect(parseAddr('4096', 'cf', fail)).toEqual({ cpu: 'cf', addr: 4096 });
    expect(parseAddr('0x1000', 'sharc', fail)).toEqual({ cpu: 'sharc', addr: 4096 });
  });

  it('takes the CPU of a cpu:number address over the default', () => {
    expect(parseAddr('sharc:0xb80105', 'cf', fail)).toEqual({ cpu: 'sharc', addr: 0xb80105 });
  });

  it('refuses an unknown CPU, a negative, fractional or non-numeric address', () => {
    expect(() => parseAddr('arm:1', 'cf', fail)).toThrow('bad CPU in arm:1');
    for (const bad of ['-1', '1.5', 'zz', '', '1e400'])
      expect(() => parseAddr(bad, 'cf', fail), bad).toThrow('bad address');
  });
});

describe('hexPair', () => {
  it('splits ID=HEX with or without 0x', () => {
    expect(hexPair('mod=1f00', '--load', fail)).toEqual(['mod', 0x1f00]);
    expect(hexPair('mod=0x1f00', '--load', fail)).toEqual(['mod', 0x1f00]);
  });

  it('splits at the first = only, so a path-like id keeps its text', () => {
    expect(hexPair('a=b=10', '--load', fail)[0]).toBe('a');
  });

  it('refuses a spec without =, naming the option', () => {
    expect(() => hexPair('mod', '--dsp-base', fail)).toThrow('--dsp-base ID=HEX');
  });

  it('gives NaN for a value that is not hex (the wasm refuses it)', () => {
    expect(hexPair('mod=zz', '--load', fail)[1]).toBeNaN();
  });
});

describe('analyseSpec', () => {
  it('splits ID=MODULE.dkm:DSP.dko.json', () => {
    expect(analyseSpec('echo=out/echo.dkm:out/echo.dko.json', fail)).toEqual([
      'echo',
      'out/echo.dkm',
      'out/echo.dko.json',
    ]);
  });

  it('refuses a missing id separator, module or object file', () => {
    for (const bad of ['echo', 'echo=only.dkm', 'echo=:b.json', 'echo='])
      expect(() => analyseSpec(bad, fail), bad).toThrow('--analyse ID=MODULE.dkm:DSP.dko.json');
  });
});
