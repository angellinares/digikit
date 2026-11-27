import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const directory = import.meta.dirname;

test("the peer plays voices from the stock frame, guards them, and acknowledges the submitting ticket", () => {
  const build = mkdtempSync(join(tmpdir(), "peer-audio-host-"));
  try {
    const binary = join(build, "frame-host");
    execFileSync(
      "cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-DPEER_AUDIO_HOST_TEST",
        "-I",
        join(directory, "../../../../sdk/include"),
        "-I",
        join(directory, "../../../../ports/bindings/include"),
        join(directory, "frame-host.c"),
        join(directory, "../src/peer/frame.c"),
        join(directory, "../src/main/transport.c"),
        // the native build of the fixture voice that tests/fixtures/modules/peer-voice packs
        join(directory, "../../../../tests/fixtures/modules/peer-voice/src/voice/voice.c"),
        "-o",
        binary,
      ],
      { timeout: 20_000 },
    );
    execFileSync(binary, { timeout: 20_000 });
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
});

test("the copied receiver refers only to symbols relative to itself", () => {
  const object = JSON.parse(readFileSync(join(directory, "../build/peer-audio.dko.json"), "utf8"));
  const section = ".text.peer_audio";
  const local = new Set(
    object.symbols
      .filter((s: { section: string }) => s.section === section)
      .map((s: { name: string }) => s.name),
  );
  const relocs = object.relocs.filter((r: { section: string }) => r.section === section);
  expect(relocs.length).toBeGreaterThan(0);
  for (const { type, symbol } of relocs) {
    expect(type).toMatch(/^cf\.pc/);
    expect(local.has(symbol)).toBe(true);
  }
});

test("the copied receiver, voice host included, fits the DDR between its address and the state", () => {
  const object = JSON.parse(readFileSync(join(directory, "../build/peer-audio.dko.json"), "utf8"));
  const section = object.sections.find((s: { name: string }) => s.name === ".text.peer_audio");
  const layout = readFileSync(join(directory, "../build/gen/layout.h"), "utf8");
  const value = (name: string) => Number(new RegExp(`#define ${name} (\\d+)`).exec(layout)?.[1]);
  expect(section.size).toBeLessThanOrEqual(value("PA_STATE") - value("PA_RECEIVER"));
});
