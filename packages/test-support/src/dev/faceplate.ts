import { spawn } from 'node:child_process';
import net from 'node:net';
import { readSocket } from '@digi/control-client';
import { repoRoot } from '../index.ts';

/** A free local port. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/**
 * The desktop's live faceplate (a Vite server that proxies the daemon's control socket) in a browser, until SIGNAL aborts. Only this server's process group is
 * stopped; the emulator stays for the next call.
 */
export async function serveFaceplate(runDir: string, signal: AbortSignal): Promise<void> {
  const socket = readSocket(runDir);
  if (!socket) throw new Error(`the daemon in ${runDir} has no control socket`);
  const port = await freePort();
  console.log(`Live faceplate: http://127.0.0.1:${port}/panel.html`);
  const child = spawn(
    'pnpm',
    [
      '--filter',
      '@digi/desktop',
      'exec',
      'vite',
      '--config',
      'ui/preview/live.vite.config.ts',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
      '--open',
      '/panel.html',
    ],
    { cwd: repoRoot(), env: { ...process.env, DIGI_LIVE_SOCKET: socket }, detached: true, stdio: 'inherit' },
  );
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = () => {
    // pnpm starts Vite: end the group even when pnpm has already gone
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  await exited;
  stop();
}
