// What emu-slot.mjs leaves for tools/nx/status.mjs: the holder identity beside the slot lock, and the last admission
// decision in a waiter's ticket. The lock file itself keeps holding only the pid.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquire, holderFile, release } from '../../devtools/emu-slot.mjs';

const dirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-slot-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const identity = { target: 'p:test-device--a--dn2', lane: '/lanes/x', mode: 'zero' };
const quiet = () => {};

describe('emu-slot identity', () => {
  it('writes the holder identity and keeps the lock a bare pid', async () => {
    const dir = tmp();
    const task = { cores: 1, priority: 1, capacity: 8, ...identity };
    const { lock, admit } = await acquire(dir, 2, true, quiet, task);
    expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
    const holder = JSON.parse(fs.readFileSync(holderFile(dir), 'utf8'));
    expect(holder).toMatchObject({ ...identity, cores: 1 });
    release(lock);
    release(admit);
  });

  it('records why a waiter is not admitted, then clears the ticket on admission', async () => {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'slot-0'), String(process.pid)); // another emulator, as far as the slots know
    let idle = 0.5;
    const task = { cores: 3, priority: 1, capacity: 12, reserve: 4, idleCores: async () => idle, ...identity };
    const taken = acquire(dir, 2, true, quiet, task);
    const ticketName = () => fs.readdirSync(dir).find((n) => n.startsWith('wait-') && !n.endsWith('.tmp'));
    let ticket;
    for (let i = 0; i < 100 && !ticket?.decision; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        ticket = JSON.parse(fs.readFileSync(path.join(dir, ticketName()), 'utf8'));
      } catch {
        /* torn or gone */
      }
    }
    expect(ticket).toMatchObject({ ...identity, cores: 3, overtaken: 0 });
    expect(ticket.decision).toEqual({ idle: 0.5, needed: 7, reason: 'idle 0.5 < 7 (reserve 4 + 3)' });
    idle = 20;
    const { lock, admit } = await taken;
    expect(ticketName()).toBeUndefined();
    expect(fs.existsSync(lock)).toBe(true);
    release(lock);
    release(admit);
  });

  it('says a waiter is behind the head waiter and keeps its overtaken count', async () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, `wait-${process.pid}.900`),
      JSON.stringify({ priority: 1000, at: 1, cores: 1, overtaken: 0, target: 'head:t' }),
    );
    const task = { cores: 1, priority: 1, capacity: 8, ...identity };
    const taken = acquire(dir, 2, true, quiet, task);
    let mine;
    for (let i = 0; i < 100 && !mine?.decision; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const name = fs.readdirSync(dir).find((n) => /^wait-\d+\.\d+$/.test(n) && !n.endsWith('.900'));
      if (name) mine = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    }
    expect(mine.decision).toEqual({ reason: 'behind a higher-priority waiter', head: 'head:t' });
    fs.rmSync(path.join(dir, `wait-${process.pid}.900`));
    const { lock, admit } = await taken;
    release(lock);
    release(admit);
  });
});
