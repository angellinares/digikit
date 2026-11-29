// The usb-fast STATUS view of `wb samples put --speed` (wb.mjs): decodes the reply words into the line the command prints.

/**
 * `status` is the body of the plain STATUS reply (big-endian words: 18 staging bytes, 19 receive ring slots of the live block);
 * `maskBody` is the body of the `S` query when it succeeded, else undefined. A missing value prints `?`.
 */
export function speedLine(status, maskBody) {
  const b = Buffer.from(status);
  const word = (i) => (b.length >= 4 * i + 4 ? b.readUInt32BE(4 * i) : undefined);
  const mask = maskBody === undefined ? undefined : Buffer.from(maskBody).readUInt32BE(0);
  return `speed mask ${mask === undefined ? '?' : `0x${mask.toString(16)}`} staging bytes ${word(18) ?? '?'} ring slots ${word(19) ?? '?'}`;
}
