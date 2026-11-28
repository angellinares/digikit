/** The panel keys and knobs a prepared fixture drives, from a faceplate (`faceplates/<stem>.toml`). */
export interface FixturePanelSource {
  keys: readonly { code: number; legend?: string; style?: string }[];
  knobs: readonly { label: string; encoder?: number }[];
}

export interface FixturePanel {
  trigger: number;
  sendEncoder: number;
  fx?: number;
  amp?: number;
}

export function fixturePanelControls(panel: FixturePanelSource | undefined): FixturePanel | undefined {
  if (!panel) return;
  const trigger = panel.keys.find(({ legend, style }) => legend === '1' && style === 'trig')?.code;
  const sendEncoder = panel.knobs.find(({ label }) => label === 'A')?.encoder;
  const fx = panel.keys.find(({ legend }) => legend === 'FX')?.code;
  const amp = panel.keys.find(({ legend }) => legend === 'AMP')?.code;
  if (trigger !== undefined && sendEncoder !== undefined) return { trigger, sendEncoder, fx, amp };
}
