// Integration: the real digi-emud-nodsp binary (`pnpm nx:pilot run digi-control:daemon-nodsp`), no firmware.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { readSocket, spawnDaemon } from '../src/index.ts';

const binary = path.resolve(fileURLToPath(import.meta.url), '../../../../dist/bin/digi-emud-nodsp');
const here = path.dirname(fileURLToPath(import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves when PID is gone; a process is no event source, so poll, with a hang guard. */
async function gone(pid: number, limitMs = 20_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (alive(pid)) {
    assert.ok(Date.now() < deadline, `daemon ${pid} still runs ${limitMs} ms after its parent died`);
    await new Promise((r) => setTimeout(r, 50)); // wall-time: polling a pid for exit, bounded by the guard above
  }
}

test('a daemon exits when the process that started it is killed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-life-'));
  const script = path.join(dir, 'parent.mjs');
  fs.writeFileSync(
    script,
    `import { spawnDaemon } from ${JSON.stringify(path.join(here, '../src/daemon.ts'))};
const d = await spawnDaemon({ binary: ${JSON.stringify(binary)}, runDir: ${JSON.stringify(path.join(dir, 'run'))} });
console.log('pid ' + d.process.pid);
setInterval(() => {}, 1000);
`,
  );
  const parent = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      let out = '';
      parent.stdout.on('data', (chunk: Buffer) => {
        out += chunk;
        const m = /pid (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      parent.once('exit', (code) => reject(new Error(`parent exited ${code} before the daemon was up`)));
    });
    assert.ok(alive(pid));
    parent.kill('SIGKILL');
    await gone(pid);
  } finally {
    parent.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a daemon started to outlive its parent exits after its idle time with no request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-idle-'));
  try {
    const daemon = await spawnDaemon({
      binary,
      runDir: dir,
      exitWithParent: false,
      args: ['--idle-exit', '1'],
    });
    const pid = daemon.process.pid!;
    // a request resets the clock; once the calls stop the daemon quits by itself
    await daemon.client.call('status', {});
    await gone(pid);
    assert.equal(readSocket(dir), null);
    daemon.client.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
