import { button, encoder, type Session } from '@digi/test-support';
import { SETTLE, type Rt } from './panel-waits.ts';
import { bounded } from './guest-access.ts';

/** Turn an encoder (Python `do_turn` + `run_ms`). */
export async function panelTurn(rt: Rt, enc: string, by: number, ms: number) {
  await bounded(() => rt.session.client.inputTurn(encoder(enc), by));
  await rt.ui.wait({ ms: 10 + ms, why: SETTLE });
}

/** Hold or release a key (Python `emu.button`). */
export const panelKey = (session: Session, key: string, down: boolean) =>
  bounded(() => session.client.inputButton(button(key), down));
