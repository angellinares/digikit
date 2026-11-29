import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fromBinary, toBinary, toJson, type DescMessage } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { CoverageSchema, ListReplySchema, ListRequestSchema, ProjectSchema } from '../src/gen/project_manager_pb.js';
import { cases, type Case } from '../src/vectors.ts';

const schemas: Record<string, DescMessage> = {
  ListRequest: ListRequestSchema,
  Project: ProjectSchema,
  ListReply: ListReplySchema,
  Coverage: CoverageSchema,
};
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const schemaOf = (c: Case) => schemas[c.message] as DescMessage;
const all = cases();
// the device codec drops unknown fields; protobuf-es keeps them unless told not to
const noUnknown = { writeUnknownFields: false };
const okCases = all.filter((c) => c.expect === 'ok');
const refused = (name: string) => all.find((c) => c.name === name) as Case;

// the committed file the C codec test reads (packages/patchkit/tests/wire_roundtrip.rs)
const committed: { cases: Case[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../runtime/core/vectors/wire-vectors.json', import.meta.url)), 'utf8'),
);

describe('vector generation', () => {
  it('gives the same cases on every call (the random cases are seeded)', () => {
    expect(cases()).toEqual(all);
  });

  it('names each case once and gives every case an input', () => {
    expect(new Set(all.map((c) => c.name)).size).toBe(all.length);
    for (const c of all) expect(c.input_hex).toMatch(/^([0-9a-f]{2})*$/);
  });

  it('writes an output and the message JSON for ok cases only', () => {
    for (const c of all) {
      expect(c.output_hex !== undefined).toBe(c.expect === 'ok');
      expect(c.json !== undefined).toBe(c.expect === 'ok');
    }
  });

  it('draws random values inside the limits of the device codec, so no random case is a hidden refusal', () => {
    const random = okCases.filter((c) => c.name.startsWith('random-'));
    expect(random).toHaveLength(200);
    for (const c of random) {
      const msg = fromBinary(schemaOf(c), bytes(c.input_hex)) as Record<string, any>;
      if (c.message === 'Project') expect(Buffer.byteLength(msg.name)).toBeLessThanOrEqual(16);
      if (c.message === 'ListReply') expect(msg.items.length).toBeLessThanOrEqual(16);
      if (c.message === 'Coverage') {
        expect(msg.blob.length).toBeLessThanOrEqual(8);
        expect(msg.levels.length).toBeLessThanOrEqual(6);
        expect(Buffer.byteLength(msg.label)).toBeLessThanOrEqual(5);
        expect(msg.tags.length).toBeLessThanOrEqual(3);
        for (const t of msg.tags) expect(Buffer.byteLength(t)).toBeLessThanOrEqual(4);
        expect(msg.deltas.length).toBeLessThanOrEqual(4);
        expect(msg.bits.length).toBeLessThanOrEqual(5);
        expect(msg.modes.length).toBeLessThanOrEqual(3);
      }
    }
  });

  it('keeps cases whose input is not the canonical encoding, with the canonical bytes as output', () => {
    const odd = okCases.filter((c) => c.input_hex !== c.output_hex);
    expect(odd.map((c) => c.name)).toContain('request-overlong-varint');
    expect(refused('request-overlong-varint').input_hex).toBe('088100');
    expect(okCases.find((c) => c.name === 'request-overlong-varint')?.output_hex).toBe('0801');
    expect(okCases.find((c) => c.name === 'coverage-unpacked-levels')?.output_hex).toBe('2203010203');
  });
});

describe('protobuf-es against the vectors (generated and committed)', () => {
  for (const [label, list] of [
    ['generated', all],
    ['committed', committed.cases],
  ] as const) {
    it(`decodes and re-encodes every ok case of the ${label} set to its output and JSON`, () => {
      const ok = list.filter((c) => c.expect === 'ok');
      expect(ok.length).toBeGreaterThan(200);
      for (const c of ok) {
        const msg = fromBinary(schemaOf(c), bytes(c.input_hex));
        expect(hex(toBinary(schemaOf(c), msg, noUnknown)), c.name).toBe(c.output_hex);
        expect(toJson(schemaOf(c), msg), c.name).toEqual(c.json);
      }
    });
  }

  it('re-encoding an output gives the same bytes (outputs are canonical)', () => {
    for (const c of okCases) {
      const again = toBinary(schemaOf(c), fromBinary(schemaOf(c), bytes(c.output_hex as string)), noUnknown);
      expect(hex(again), c.name).toBe(c.output_hex);
    }
  });

  it('refuses malformed wire data', () => {
    for (const name of [
      'request-truncated-varint',
      'request-wrong-wire-type',
      'request-field-zero',
      'request-group',
      'request-varint-11-bytes',
      'request-unknown-length-past-end',
      'request-unknown-fixed32-truncated',
      'project-name-truncated',
      'reply-truncated-item',
      'coverage-levels-packed-truncated',
    ]) {
      const c = refused(name);
      expect(c.expect, name).toBe('refuse');
      expect(() => fromBinary(schemaOf(c), bytes(c.input_hex)), name).toThrow();
    }
  });

  it('keeps the limit refusals well-formed protobuf: only the device codec refuses them', () => {
    const name17 = fromBinary(ProjectSchema, bytes(refused('project-name-17').input_hex));
    expect(Buffer.byteLength(name17.name)).toBe(17);
    expect(fromBinary(ListReplySchema, bytes(refused('reply-17-items').input_hex)).items).toHaveLength(17);
    expect(fromBinary(CoverageSchema, bytes(refused('coverage-blob-9').input_hex)).blob).toHaveLength(9);
    expect(fromBinary(CoverageSchema, bytes(refused('coverage-levels-7-unpacked').input_hex)).levels).toHaveLength(7);
  });
});
