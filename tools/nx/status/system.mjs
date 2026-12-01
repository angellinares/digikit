// The real outside reads of the report: the process table, the files, the CPU samples and the worktrees.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { budget, coreCounts, reserve, workCores } from '../resources.mjs';
import { busyShare } from './machine.mjs';

const git = (...args) => {
  const done = spawnSync('git', args, { encoding: 'utf8' });
  return done.status === 0 ? done.stdout.trim() : undefined;
};

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

export const realIo = {
  readdir: (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return undefined;
    }
  },
  read: (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
  alive,
};

// Root paths of the worktrees of this clone.
export const listWorktrees = () =>
  (git('worktree', 'list', '--porcelain') ?? '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice(9));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `sampleMs` apart: two CPU samples give the busy share.
export const collectDeps = async (sampleMs = 500) => {
  const before = os.cpus();
  const ps = spawnSync('ps', ['-Ao', 'pid,ppid,pcpu,rss,etime,command'], {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  }).stdout;
  await sleep(sampleMs);
  const cores = coreCounts();
  const common = git('rev-parse', '--git-common-dir');
  const commonDir = common ? path.resolve(common) : undefined;
  return {
    io: realIo,
    now: Date.now(),
    ps,
    self: process.pid,
    worktrees: listWorktrees(),
    slotDir: process.env.DIGI_EMU_SLOT_DIR ?? path.join(commonDir ?? '.git', 'emu-slots'),
    // benchlock keeps its holders in the main checkout.
    benchDir: path.join(commonDir ? path.dirname(commonDir) : '.', 'out', '.benchlock.d'),
    cores,
    load: os.loadavg()[0],
    busy: busyShare(before, os.cpus(), cores),
    capacity: budget(workCores(), process.env.DIGI_BUDGET).budget,
    reserve: reserve(),
  };
};
