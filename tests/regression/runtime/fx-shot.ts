import fs from 'node:fs';
import path from 'node:path';
import { type Session } from '@digi/test-support';
import { record } from './artifacts.ts';
import { bounded } from './guest-access.ts';

/** Preserve the exact decoded OLED image and hash for pixel comparisons. */
export async function shot(session: Session, artifacts: string, tag: string): Promise<string> {
  const frame = await bounded(() => session.client.framebufferGet({ hash: true, data: true }));
  if (!frame.sha256 || !frame.data_b64) throw new Error('route screenshot lacks OLED bytes or hash');
  const bytes = Buffer.from(frame.data_b64, 'base64');
  if (bytes.length !== 1024) throw new Error('route screenshot has an invalid OLED byte count');
  fs.writeFileSync(path.join(artifacts, `${tag}.oled`), bytes);
  record(artifacts, `${tag}-frame`, frame);
  return frame.sha256;
}
