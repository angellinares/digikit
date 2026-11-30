import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const directory = import.meta.dirname;

test("the MAIN sample store reserves, streams, folds, publishes and clears over the shared mailbox as SampleStore 1.0 says", () => {
  const build = mkdtempSync(join(tmpdir(), "peer-audio-sample-store-"));
  try {
    const binary = join(build, "sample-store");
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
        join(directory, "sample-store.c"),
        join(directory, "../src/main/owner_map.c"),
        join(directory, "../src/main/sample_store.c"),
        "-o",
        binary,
      ],
      { timeout: 20_000 },
    );
    expect(() => execFileSync(binary, { timeout: 20_000 })).not.toThrow();
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
});
