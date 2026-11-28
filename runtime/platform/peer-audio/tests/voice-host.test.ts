import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const directory = import.meta.dirname;
// The real SHOT pack of the Syntakt build, made by `digikit/shot:pack` (the target of this project depends on it).
const shotPack = join(directory, "../../../../dist/modules/st/shot.dkm");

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
        join(directory, "../../../../sdk/include"),
        "-I",
        join(directory, "../../../../ports/bindings/include"),
        join(directory, "voice-host.c"),
        join(directory, "../src/main/voice_host.c"),
        join(directory, "../src/main/dsp_host.c"),
        join(directory, "../src/main/owner_map.c"),
        join(directory, "../src/main/sample_store.c"),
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
