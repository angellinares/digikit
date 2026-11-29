import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const directory = import.meta.dirname;
const root = join(directory, "../../../../..");
const peerAudio = join(root, "runtime/platform/peer-audio");
// The real SHOT pack of the peer-CPU build, made by `digikit/shot:pack` (the `test-host` target of this project depends on it).
const shotPack = join(root, "dist/modules/st/shot.dkm");

test("the MAIN voice host streams, refuses, binds, retires and shares the mailbox as VoiceHost 1.0 says", () => {
  const build = mkdtempSync(join(tmpdir(), "peer-audio-voice-host-"));
  try {
    const binary = join(build, "voice-host");
    execFileSync(
      "cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-I",
        join(root, "sdk/include"),
        "-I",
        join(root, "ports/bindings/include"),
        join(directory, "peer-voice-host.c"),
        join(peerAudio, "src/main/voice_host.c"),
        join(peerAudio, "src/main/dsp_host.c"),
        join(peerAudio, "src/main/owner_map.c"),
        join(peerAudio, "src/main/sample_store.c"),
        join(peerAudio, "src/main/stored_defaults.c"),
        "-o",
        binary,
      ],
      { timeout: 20_000 },
    );
    expect(() => execFileSync(binary, [shotPack], { timeout: 20_000 })).not.toThrow();
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
});
