// Nx plugin: one project per Cargo workspace member (read from Cargo.toml files, cargo is not run).
// Edges: path dependencies between members, in every dependency table.
// rust-tests is cached for HERMETIC crates (direct cargo nextest into dist/cargo-tests); the others run
// through tools/nx/rust-env.mjs uncached.
import { existsSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { DependencyType } from '@nx/devkit';
import { BUILD_SOURCES, NOT_BUILD_INPUTS, buildSourcesInput } from './not-build-inputs.mjs';
import { RUST_PIN } from './toolchain-pins.mjs';
import { read } from './toml.mjs';

// The packs whose `needs` verdict tests read from dist/bytes/pack-verdicts.json (one list: tests/regression/runtime/needs-packs.json).
const NEEDS_PACKS = JSON.parse(
  readFileSync(new URL('../../tests/regression/runtime/needs-packs.json', import.meta.url), 'utf8'),
).modules;

const KINDS = ['dependencies', 'dev-dependencies', 'build-dependencies'];

// Files no build reads: test sources, Markdown and the Nx project files (tools/nx/not-build-inputs.mjs). A `project.json` edit changes
// the task's own hash, never a binary. Without this exclusion an edit of a test file or a README selects every suite that consumes a build.
// emud_key.py (`is_not_build_input`) leaves the same files out of the daemon key.
export const NOT_COMPILED = NOT_BUILD_INPUTS;

// CLI builds into dist/ (gitignored). Copy then rename: a running process keeps the old file.
const CLI = {
  patchkit: {
    build: 'cargo build -p patchkit --features record-rules --release --offline --target-dir dist/cargo',
    bin: 'patchkit',
    dir: 'patchkit',
    key: 'node tools/nx/patchkit-key.mjs', // dist/bytes/patchkit-test-<device>.key, the key of live device tests
    // The test-source rule is compiled into patchkit (include_str!) and read by the key script.
    inputs: [
      BUILD_SOURCES,
      `^${BUILD_SOURCES}`,
      '{workspaceRoot}/config/test-source-patterns.json',
      '{workspaceRoot}/tools/nx/test-source.mjs',
      '{workspaceRoot}/sdk/proto/**/*', // wasm.rs: `include_str!` of dk/options.proto
      ...NOT_COMPILED,
    ],
  },
  'plusdrive-format': {
    build: 'cargo build -p plusdrive-format --bin plusdrive --release --locked --offline --target-dir dist/cargo',
    bin: 'plusdrive',
    dir: 'plusdrive',
    inputs: [BUILD_SOURCES, `^${BUILD_SOURCES}`, ...NOT_COMPILED],
  },
};
// The build of a CLI compiles the normal and build dependencies of its crates, never their dev-dependencies (test-support crates):
// `^default` would add those, so the inputs name the closure of the other two kinds.
// Cargo runs no npm package: without an `externalDependencies` entry Nx hashes every external dependency, and any npm bump re-keys the target.
const NO_NPM = { externalDependencies: [] };
// A target that runs tools/nx/rust-env.mjs also hashes smol-toml, which that script imports.
const RUST_ENV_NPM = { externalDependencies: ['smol-toml'] };
const BUILT_KINDS = ['dependencies', 'build-dependencies'];
const builtInputs = (workspaceRoot, crateRoot, inputs) => [
  ...(inputs ?? [BUILD_SOURCES, `^${BUILD_SOURCES}`, ...NOT_COMPILED]).map((i) =>
    i === `^${BUILD_SOURCES}`
      ? { input: BUILD_SOURCES, projects: pathDepNames(workspaceRoot, crateRoot, new Set(), BUILT_KINDS) }
      : i,
  ),
  NO_NPM,
];
const cliTarget = ({ build, bin, dir, key, inputs }) => ({
  executor: 'nx:run-commands',
  cache: false,
  ...(inputs && { inputs }),
  parallelism: true, // cargo locks dist/cargo itself and the install step is cp+mv, so it may run beside other tasks
  outputs: [`{workspaceRoot}/dist/${dir}/${bin}`, ...(key ? ['{workspaceRoot}/dist/bytes/patchkit-test-*.key'] : [])],
  options: {
    commands: [
      build,
      `mkdir -p dist/${dir} && cp dist/cargo/release/${bin} dist/${dir}/${bin}.tmp && mv -f dist/${dir}/${bin}.tmp dist/${dir}/${bin}`,
      ...(key ? [key] : []),
    ],
    parallel: false,
    cwd: '.',
  },
});

// Extra targets of named crates.
const CRATE_TARGETS = {
  'sharc-rig': {
    build: {
      executor: 'nx:run-commands',
      cache: false, // cargo decides; the hash file it writes is the cache key of the tasks that run the rig
      parallelism: true,
      description:
        'Builds the SHARC-only rig against the shared generated core into dist/bin/sharc-rig and writes dist/bytes/sharc-rig.sha256 (tools/nx/sharc-rig-bin.mjs).',
      inputs: [
        'default',
        '^production',
        '{workspaceRoot}/Cargo.toml',
        '{workspaceRoot}/Cargo.lock',
        '{workspaceRoot}/tools/nx/sharc-rig-bin.mjs',
        '{workspaceRoot}/tools/nx/rust-env.mjs',
        '{workspaceRoot}/out/native/shared-core/gen/CORE_FINGERPRINT',
      ],
      outputs: ['{workspaceRoot}/dist/bin/sharc-rig', '{workspaceRoot}/dist/bytes/sharc-rig.sha256'],
      options: { command: 'node tools/nx/sharc-rig-bin.mjs', cwd: '.' },
    },
  },
  patchkit: {
    'device-bytes': {
      executor: 'nx:run-commands',
      cache: false, // runs every time (under a second): the file it writes is part of the cache key of the device tasks
      parallelism: true,
      description:
        'Writes dist/bytes/core-objects.sha256: the hash of each committed core object without its source hash.',
      inputs: [
        '{workspaceRoot}/tools/nx/device-bytes.mjs',
        '{workspaceRoot}/tools/nx/tracked-objects.mjs',
        '{workspaceRoot}/tools/nx/module-manifests.mjs',
        '{workspaceRoot}/tools/nx/object-hash.mjs',
        { dependentTasksOutputFiles: '**/*', transitive: true },
      ],
      dependsOn: [{ target: 'build-objects', projects: ['tag:core-objects'] }],
      outputs: ['{workspaceRoot}/dist/bytes/core-objects.sha256'],
      options: { command: 'node tools/nx/device-bytes.mjs', cwd: '.' },
    },
    'pack-verdicts': {
      executor: 'nx:run-commands',
      cache: false, // under a second: the file it writes is part of the key of the device tasks that read it
      parallelism: true,
      description:
        'Writes dist/bytes/pack-verdicts.json: the `patchkit needs` verdict of each pack in tests/regression/runtime/needs-packs.json.',
      inputs: [
        '{workspaceRoot}/tools/nx/pack-verdicts.mjs',
        '{workspaceRoot}/tests/regression/runtime/needs-packs.json',
        { dependentTasksOutputFiles: '**/*', transitive: true },
      ],
      dependsOn: ['cli', ...NEEDS_PACKS.map((id) => `${id}:pack`)],
      outputs: ['{workspaceRoot}/dist/bytes/pack-verdicts.json'],
      options: { command: 'node tools/nx/pack-verdicts.mjs', cwd: '.' },
    },
    'device-images': {
      executor: 'nx:run-commands',
      cache: false, // a few seconds: the file it writes is part of the merge key of the device tasks
      parallelism: true,
      description:
        'Writes dist/bytes/images.sha256 and dist/bytes/images-<device>.sha256: the hash of the image `patchkit apply` makes from each acceptance firmware with each patch set, in one file for all devices and one per device.',
      inputs: [
        '{workspaceRoot}/tools/nx/device-images.mjs',
        '{workspaceRoot}/tools/nx/image-jobs.mjs',
        '{workspaceRoot}/tools/nx/device-inputs.mjs',
        '{workspaceRoot}/tests/regression/runtime/image-roots.json',
        { dependentTasksOutputFiles: '**/*', transitive: true },
      ],
      dependsOn: ['cli', { target: 'build-objects', projects: ['tag:acceptance-image'] }],
      outputs: [
        '{workspaceRoot}/dist/bytes/images.sha256',
        '{workspaceRoot}/dist/bytes/images-*.sha256',
        '{workspaceRoot}/dist/bytes/images',
      ],
      options: { command: 'node tools/nx/device-images.mjs', cwd: '.' },
    },
  },
  dkprof: {
    wasm: {
      executor: 'nx:run-commands',
      cache: false,
      description: 'Builds the dkprof wasm that wb (profile, addrmap and module commands) loads.',
      outputs: ['{workspaceRoot}/apps/web/public/dkprof.wasm'],
      options: { command: 'node tools/nx/wasm.mjs --dkprof-only', cwd: '.' },
    },
  },
  dksample: {
    wasm: {
      executor: 'nx:run-commands',
      cache: false,
      description: 'Builds the dksample wasm that sample device tests load.',
      outputs: ['{workspaceRoot}/apps/web/public/dksample.wasm'],
      options: { command: 'node tools/nx/wasm.mjs --dksample-only', cwd: '.' },
    },
  },
};

// The sources the daemon is built from (SOURCE_GLOBS of tools/devtools/emud_key.py, without the Python tools that run the build).
// The store keys the binary by content; these inputs make a source edit select the task, and so every task that consumes the binary.
// This is the one hand list, for the `daemons` target, whose Python recipe (emud_key.py SOURCE_GLOBS) hashes the same files: change both
// together. `daemon-nodsp` does not use it: it builds one crate, so its inputs are the crate graph (`default`, `^default`) plus the
// extra files in DAEMON_NODSP_EXTRA, checked against the files cargo read (`node tools/nx/cargo-depfiles.mjs`).
const DAEMON_BUILD_SOURCES = [
  '{workspaceRoot}/Cargo.toml',
  '{workspaceRoot}/Cargo.lock',
  '{workspaceRoot}/rust-toolchain*',
  '{workspaceRoot}/.cargo/**/*',
  '{workspaceRoot}/packages/emulator/**/*',
  // The emulator guide is developer documentation and is never read by the daemon build.
  '!{workspaceRoot}/packages/emulator/README.md',
  '{workspaceRoot}/packages/dkaddrmap/**/*',
  '{workspaceRoot}/packages/dkprof/**/*',
  '{workspaceRoot}/packages/dksharc/**/*',
  '{workspaceRoot}/packages/dkneeds/**/*',
  '{workspaceRoot}/packages/dksample/**/*',
  '{workspaceRoot}/packages/dkupload/**/*',
  '{workspaceRoot}/packages/patchkit/**/*',
  ...NOT_COMPILED,
  '{workspaceRoot}/runtime/core/abi/{Cargo.toml,src/**/*}',
  '{workspaceRoot}/runtime/core/fit/{Cargo.toml,build.rs,src/**/*}',
  '{workspaceRoot}/runtime/core/sdk/{Cargo.toml,build.rs,src/**/*}',
  '{workspaceRoot}/devices/**/*',
  '{workspaceRoot}/ports/*.toml',
  '{workspaceRoot}/ports/fw/**/*',
  '{workspaceRoot}/tests/scenarios/*.json', // read by include_str! in the emulator crates
  '{workspaceRoot}/sdk/sdk.toml',
  '{workspaceRoot}/sdk/proto/**/*', // patchkit's wasm.rs `include_str!` of dk/options.proto
  '{workspaceRoot}/runtime/core/abi.toml',
  '{workspaceRoot}/tools/patchkit/toolchain/**/*',
  '{workspaceRoot}/tools/sharc_dev/sharc_core/seed_tables.py',
  '{workspaceRoot}/config/test-source-patterns.json',
];

// Files outside the crates that the digi-emud build reads (include_str!, build scripts) and what runs it. The crate files come from the
// project graph (path dependencies of digi-control).
export const DAEMON_NODSP_EXTRA = [
  '{workspaceRoot}/Cargo.toml',
  '{workspaceRoot}/Cargo.lock',
  '{workspaceRoot}/rust-toolchain*',
  '{workspaceRoot}/.cargo/**/*',
  '{workspaceRoot}/tools/nx/toolchain-pins.mjs',
  '{workspaceRoot}/tools/nx/rust-env.mjs',
  '{workspaceRoot}/devices/**/*',
  '{workspaceRoot}/ports/*.toml',
  '{workspaceRoot}/ports/fw/**/*',
  '{workspaceRoot}/sdk/sdk.toml',
  '{workspaceRoot}/sdk/proto/**/*', // patchkit's wasm.rs `include_str!` of dk/options.proto (digi-emud links patchkit)
  '{workspaceRoot}/runtime/core/abi.toml',
  '{workspaceRoot}/config/test-source-patterns.json',
  '{workspaceRoot}/tools/patchkit/toolchain/**/*',
  '{workspaceRoot}/tests/scenarios/*.json', // read by include_str! in the emulator crates
];

// Gate helper targets. They build under dist/ or out/native; out/ is never an Nx output.
const GATE = {
  'digi-control': {
    daemons: {
      executor: 'nx:run-commands',
      cache: false,
      parallelism: true, // no gate task is exclusive; an exclusive task scheduled mid-run makes Nx wait for every running task
      outputs: [
        '{workspaceRoot}/dist/daemons.json',
        '{workspaceRoot}/dist/bytes/daemon-test.key',
        '{workspaceRoot}/dist/bytes/daemon-test-*.key',
      ],
      inputs: [
        ...DAEMON_BUILD_SOURCES,
        '{workspaceRoot}/tools/devtools/emud_key.py',
        '{workspaceRoot}/tools/devtools/verify_build.py',
        '{workspaceRoot}/tools/devtools/stablebin.py',
        '{workspaceRoot}/tools/devtools/store.py',
        '{workspaceRoot}/tools/devtools/core_store.py',
        '{workspaceRoot}/tools/emulator/digi_env.py',
        '{workspaceRoot}/tools/emulator/native_pgo.py',
        '{workspaceRoot}/tools/emulator/native_target.py',
        '{workspaceRoot}/tools/emulator/native_emu.py',
        '{workspaceRoot}/tools/patchkit/pk_emud_pgo.py',
      ],
      options: {
        commands: [
          'mkdir -p dist',
          'CARGO_BUILD_JOBS=${DIGI_JOBS:-4} uv run python -m tools.devtools.verify_build daemons --env-out dist/daemons.json',
        ],
        parallel: false,
        cwd: '.',
      },
    },
    'daemon-nodsp': {
      executor: 'nx:run-commands',
      cache: true,
      parallelism: true,
      description:
        'Builds digi-emud without a SHARC core (the daemon of the devices with `[capabilities] dsp = "none"`, which boot cold) into dist/bin/digi-emud-nodsp: the binary the daemons target builds for them.',
      inputs: [BUILD_SOURCES, `^${BUILD_SOURCES}`, RUST_ENV_NPM, ...DAEMON_NODSP_EXTRA, ...NOT_COMPILED, RUST_PIN],
      // the binary and its hash: the key of the device tests of the no-DSP halves (device-test-keys.mjs, instead of daemon-test-<device>.key)
      outputs: ['{workspaceRoot}/dist/bin/digi-emud-nodsp', '{workspaceRoot}/dist/bytes/daemon-nodsp.sha256'],
      options: {
        commands: [
          // the no-core target dir and the cf-profile variant of the daemon (every workbench daemon has the run-time ColdFire profile)
          'CARGO_BUILD_JOBS=${DIGI_JOBS:-4} node tools/nx/rust-env.mjs --variant cfprof -- cargo build --release --locked --manifest-path packages/emulator/control/Cargo.toml --bin digi-emud --features cf-profile',
          `mkdir -p dist/bin && node tools/nx/rust-env.mjs --variant cfprof -- sh -c 'cp "$CARGO_TARGET_DIR/release/digi-emud" dist/bin/digi-emud-nodsp.tmp && mv -f dist/bin/digi-emud-nodsp.tmp dist/bin/digi-emud-nodsp'`,
          'mkdir -p dist/bytes && shasum -a 256 dist/bin/digi-emud-nodsp | cut -d" " -f1 > dist/bytes/daemon-nodsp.sha256',
        ],
        parallel: false,
        cwd: '.',
      },
    },
  },
  'digi-coupled': {
    build: {
      executor: 'nx:run-commands',
      cache: false,
      inputs: [BUILD_SOURCES, `^${BUILD_SOURCES}`, ...NOT_COMPILED],
      parallelism: true, // cargo jobs are capped by CARGO_BUILD_JOBS so it can build beside device tests
      // dist/coupled-dn2.json holds the sha256 of the built binary: the cache key of the targets that run it.
      outputs: ['{workspaceRoot}/dist/coupled-dn2.json'],
      options: {
        command:
          'CARGO_BUILD_JOBS=${DIGI_JOBS:-4} uv run python -m tools.emulator.coupled build --id-out dist/coupled-dn2.json',
        cwd: '.',
      },
    },
    'build-dt2': {
      executor: 'nx:run-commands',
      cache: false,
      inputs: [BUILD_SOURCES, `^${BUILD_SOURCES}`, ...NOT_COMPILED],
      parallelism: true,
      outputs: ['{workspaceRoot}/dist/coupled-dt2.json'],
      options: {
        command:
          'CARGO_BUILD_JOBS=${DIGI_JOBS:-4} uv run python -m tools.emulator.coupled build --device dt2 --id-out dist/coupled-dt2.json',
        cwd: '.',
      },
    },
  },
};

// Crates without tests; no rust-tests target.
const NO_TESTS = new Set([
  'sharc-stats',
  'sharc-gen',
  'dkfw',
  'sharc-fast-cl',
  'bootstrap-emu',
  'digiemu-desktop',
  'digi-wasm-core',
  'dynlib',
  'sharc-core-lib',
]);

// The shared fixtures (`tests/fixtures/modules`) whose `init` the contract suite of a service crate mirrors with a call list (`tests/contract.rs`): a change of a
// fixture selects the crate's tests, so the call list is read against it.
const fixture = (name) => [
  `{workspaceRoot}/tests/fixtures/modules/${name}/module.toml`,
  `{workspaceRoot}/tests/fixtures/modules/${name}/src/**/*`,
  `{workspaceRoot}/tests/fixtures/modules/${name}/build/gen/module_ids.h`,
];
const FIXTURE_SOURCE = {
  'dkrt-svc-lfo': fixture('lfo-shape'),
  'dkrt-svc-fx': [...fixture('dyn-fx-gain'), ...fixture('dyn-fx-gain-b')],
  'dkrt-svc-machines': fixture('sine'),
  'dkrt-svc-shortcuts': fixture('shortcut-demo'),
};

// Crates whose tests read no firmware, generated core or out/ data; their rust-tests are cached.
// Extra inputs are files compiled in (include_str!). Check with `node tools/nx/cargo-depfiles.mjs` after a run.
export const HERMETIC = {
  coldfire: [],
  periph: [],
  'emmc-card': [],
  dkaddrmap: [],
  dkprof: [],
  dkneeds: [],
  dksharc: [],
  'dkrt-sdk': ['{workspaceRoot}/runtime/core/vectors/settings-vectors.json'],
  'dkrt-fit': ['{workspaceRoot}/runtime/core/vectors/fit-vectors.json'],
  'dkrt-lifecycle': [],
  'device-profile': ['{workspaceRoot}/devices/*.toml'],
  dkupload: [],
  dksample: [],
  machine: [],
  'sharc-rt': [],
  dkmidi: [],
  dkbulk: [],
  // Read no firmware, generated core or out/ data (checked with firmware/, out/ and dist/ absent). The extra inputs are the files
  // compiled in or read at run time outside the crate.
  'dkrt-svc-project': ['{workspaceRoot}/runtime/core/vectors/dkp-vectors.json'],
  'dkrt-svc-machines': [
    ...FIXTURE_SOURCE['dkrt-svc-machines'],
    '{workspaceRoot}/tests/fixtures/modules/native-page/src/frame-layout.h',
    '{workspaceRoot}/tests/fixtures/records/lowered.golden',
  ],
  'dkrt-svc-fx': [...FIXTURE_SOURCE['dkrt-svc-fx'], '{workspaceRoot}/tests/fixtures/records/lowered.golden'],
  'dkrt-svc-lfo': FIXTURE_SOURCE['dkrt-svc-lfo'],
  'dkrt-svc-shortcuts': FIXTURE_SOURCE['dkrt-svc-shortcuts'],
  'dkrt-svc-samples': [],
  'dkrt-svc-rows': [],
  'dkrt-svc-bitmap': [],
  'dkrt-abi': [],
  'dkrt-link': [],
  'dkrt-svc-rt': [],
  'dkrt-test-support': [],
  // build.rs compiles tests/c/*.c against these headers and sources.
  'dkui-host': [
    '{workspaceRoot}/sdk/include/**/*',
    '{workspaceRoot}/sdk/src/**/*',
    '{workspaceRoot}/runtime/core/include/**/*',
    '{workspaceRoot}/runtime/platform/ui/{include,src}/**/*',
    '{workspaceRoot}/runtime/apps/digikit-menu/src/**/*',
    '{workspaceRoot}/ports/bindings/include/**/*',
  ],
  'sharc-fast-wasm': [],
  dkaudio: [],
  // The HTML report embeds the theme, the style and the player.
  'dsp-quality': [
    '{workspaceRoot}/packages/workbench-core/ui/styles/themes/digikit.css',
    '{workspaceRoot}/packages/workbench-core/ui/styles/palettes/lavender.css',
    '{workspaceRoot}/packages/sharc-rig-kit/src/quality-html.css',
    '{workspaceRoot}/packages/sharc-rig-kit/src/quality-listen.js',
  ],
};

// Tests of a hermetic crate that read an artifact (firmware, out/ data): a nextest filter set per crate. `rust-tests` (cached, level
// `test`) runs the crate without them; `rust-tests-integration` (uncached, level `integration`) runs only them, and they fail when
// the artifact is missing.
export const ARTIFACT_TESTS = {
  coldfire: 'binary(native_kernels)', // out/sections
  periph: 'binary(replay_smoke)', // out/mmio-trace
  'dkrt-svc-machines': 'test(/::real_host::/)', // dist/modules/st/sine.dkm (test/sine:pack) and a host build of the peer-audio MAIN sources
};

// Files outside the crate embedded by patchkit's source, unit tests and build.rs.
const COMPILE_SOURCE = {
  patchkit: [
    '{workspaceRoot}/sdk/sdk.toml',
    '{workspaceRoot}/sdk/proto/**/*', // wasm.rs `include_str!` of dk/options.proto; the build of a module with Workbench queries and generated.rs tests read it
    '{workspaceRoot}/runtime/core/abi.toml',
    '{workspaceRoot}/runtime/core/vectors/fit-vectors.json',
    '{workspaceRoot}/runtime/core/vectors/settings-vectors.json',
    '{workspaceRoot}/tests/fixtures/ping-vectors.json', // flash_rpc.rs: `include_str!` in its unit test
    '{workspaceRoot}/devices/*.toml',
    '{workspaceRoot}/devices/*.json', // cycle-factors.json: `include_str!`
    '{workspaceRoot}/tools/patchkit/toolchain/pins.toml',
    '{workspaceRoot}/tools/patchkit/toolchain/m68k-cf-none-elf-a2.json',
    '{workspaceRoot}/tools/patchkit/pk_toolchains.py',
  ],
};

// Crates whose library unit tests are cached while their integration tests (`tests/*.rs`, the binary's tests) stay uncached.
// Unit tests of patchkit read the module library, ports, devices and the toolchain pins at run time; those files are inputs
// besides what cargo compiles in (the list is also an input of the integration tests, which select on the same files). They read no firmware and no `out/` data
// (checked with both absent); `DIGI_REQUIRE_TOOLCHAINS=1` makes a missing toolchain a failure, so no skip is ever cached.
export const LIB_TESTS = {
  patchkit: {
    features: 'record-rules',
    env: { DIGI_REQUIRE_TOOLCHAINS: '1' },
    inputs: [
      ...COMPILE_SOURCE.patchkit,
      '{workspaceRoot}/{modules,runtime,services}/**/module.toml',
      '{workspaceRoot}/{modules,runtime,services,ports/bindings}/**/build/**/*',
      '{workspaceRoot}/{modules,runtime,services,ports/bindings}/**/src/**/*',
      '{workspaceRoot}/{modules,runtime,services,ports/bindings}/**/include/**/*',
      '{workspaceRoot}/tests/fixtures/{modules,runtime,services}/**/*',
      '{workspaceRoot}/ports/*.toml',
      '{workspaceRoot}/ports/fw/**/*',
      '{workspaceRoot}/tools/patchkit/toolchain/**/*',
      '{workspaceRoot}/config/test-source-patterns.json',
      '{workspaceRoot}/runtime/core/vectors/workbench-vectors.json',
    ],
  },
};

// Normalized repo-relative roots of the path dependencies of a crate (all dependency tables).
export const pathDeps = (workspaceRoot, crateRoot, kinds = KINDS) => {
  const t = read(workspaceRoot, join(crateRoot, 'Cargo.toml'));
  const tables = [t, ...Object.values(t.target ?? {})].flatMap((s) => kinds.map((k) => s[k] ?? {}));
  const deps = tables.flatMap((tbl) =>
    Object.values(tbl)
      .filter((d) => d?.path)
      .map((d) => normalize(join(crateRoot, d.path))),
  );
  return [...new Set(deps)];
};

// Package names of the path dependencies of a crate, transitively (each is a project of this plugin).
const pathDepNames = (workspaceRoot, crateRoot, seen = new Set(), kinds = KINDS) => {
  for (const dep of pathDeps(workspaceRoot, crateRoot, kinds)) {
    const { name } = read(workspaceRoot, join(dep, 'Cargo.toml')).package;
    if (seen.has(name)) continue;
    seen.add(name);
    pathDepNames(workspaceRoot, dep, seen, kinds);
  }
  return [...seen].sort();
};

// `rust-tests` of a standalone crate: a crate with its own `[workspace]` and Cargo.lock inside a module directory (the
// service crates `services/*/dks`), so no member of the root workspace. modules.mjs gives it to every module
// project whose root holds such a crate. Uncached like the non-hermetic members. The inputs are the project's own files
// (crate, Cargo.lock, tests), the production files of the projects it depends on by path (listed,
// transitively, from the Cargo.toml path dependencies) and the toolchain. A crate without tests passes (`--no-tests=pass`).
export const standaloneRustTests = (workspaceRoot, root) => {
  const manifest = join(root, 'Cargo.toml');
  if (!existsSync(join(workspaceRoot, manifest)) || !read(workspaceRoot, manifest).workspace) return null;
  return {
    executor: 'nx:run-commands',
    cache: false,
    inputs: [
      // No `^production`: a module project's Nx dependencies (the module graph) are no inputs of its crate's tests; the
      // explicit list below is the crate's cargo closure.
      ...rustInputs(workspaceRoot, false),
      { input: 'production', projects: pathDepNames(workspaceRoot, root) },
      '{workspaceRoot}/tools/nx/rust-env.mjs',
    ],
    options: {
      command: `node tools/nx/rust-env.mjs -- cargo nextest run --manifest-path ${manifest} --release --locked --offline --no-tests=pass`,
      cwd: '.',
    },
  };
};

const rustInputs = (workspaceRoot, upstream = true) => {
  const inputs = [
    'default',
    ...(upstream ? ['^production'] : []),
    '{workspaceRoot}/Cargo.toml',
    '{workspaceRoot}/Cargo.lock',
    RUST_ENV_NPM,
  ];
  if (existsSync(join(workspaceRoot, 'rust-toolchain.toml'))) inputs.push('{workspaceRoot}/rust-toolchain.toml');
  return inputs;
};

export const createNodesV2 = [
  'Cargo.toml',
  (files, _opts, ctx) =>
    files.map((f) => {
      const inputs = rustInputs(ctx.workspaceRoot);
      const rust = read(ctx.workspaceRoot, 'mise.toml').tools.rust;
      const hermeticInputs = [
        'default',
        '^production',
        '{workspaceRoot}/Cargo.toml',
        '{workspaceRoot}/Cargo.lock',
        NO_NPM,
        ...(existsSync(join(ctx.workspaceRoot, 'rust-toolchain.toml')) ? ['{workspaceRoot}/rust-toolchain.toml'] : []),
        { runtime: `rustup run ${rust} rustc -vV` },
        { runtime: 'node tools/nx/cargo-profile-env.mjs' },
        '{workspaceRoot}/tools/nx/cargo-profile-env.mjs',
        { env: 'RUSTFLAGS' },
        { env: 'CARGO_ENCODED_RUSTFLAGS' },
        { env: 'CARGO_BUILD_TARGET' },
        { env: 'RUSTC_WRAPPER' },
        { env: 'RUSTC_WORKSPACE_WRAPPER' },
        { env: 'RUST_TEST_THREADS' },
      ];
      const cachedTests = (name, command, extra = [], env) => ({
        executor: 'nx:run-commands',
        cache: true,
        inputs: [...hermeticInputs, ...extra],
        outputs: [],
        options: { command, cwd: '.', ...(env && { env }) },
      });
      const rustTests = (name) =>
        name in HERMETIC
          ? cachedTests(
              name,
              `rustup run ${rust} cargo nextest run -p ${name} --release --locked --offline --target-dir dist/cargo-tests${
                ARTIFACT_TESTS[name] ? ` -E 'not (${ARTIFACT_TESTS[name]})'` : ''
              }`,
              HERMETIC[name],
            )
          : name in LIB_TESTS
            ? cachedTests(
                name,
                `rustup run ${rust} cargo nextest run -p ${name} --lib --features ${LIB_TESTS[name].features} --release --locked --offline --target-dir dist/cargo-tests`,
                LIB_TESTS[name].inputs,
                LIB_TESTS[name].env,
              )
            : {
                executor: 'nx:run-commands',
                cache: false,
                inputs: [
                  ...inputs,
                  '{workspaceRoot}/tools/nx/rust-env.mjs',
                  ...(COMPILE_SOURCE[name] ?? []),
                  ...(FIXTURE_SOURCE[name] ?? []),
                ],
                options: {
                  command: `node tools/nx/rust-env.mjs${name === 'sharc-native' || name === 'sharc-rig' ? ' --gen' : ''} -- cargo nextest run -p ${name} --release --locked --offline`,
                  cwd: '.',
                },
              };
      // The rest of a crate with cached library tests: tests/*.rs and the binary's tests (firmware, toolchains, out/ data), uncached.
      const rustTestsIntegration = (name) => ({
        executor: 'nx:run-commands',
        cache: false,
        inputs: [
          ...inputs,
          '{workspaceRoot}/tools/nx/rust-env.mjs',
          ...(COMPILE_SOURCE[name] ?? []),
          ...(FIXTURE_SOURCE[name] ?? []),
          // The integration tests scan the module library, the devices and the ports at run time: an edit there selects them
          // (the library tests list the same files).
          ...LIB_TESTS[name].inputs,
          '{workspaceRoot}/devices/**/*',
        ],
        options: {
          command: `node tools/nx/rust-env.mjs -- cargo nextest run -p ${name} --bins --test '*' --features ${LIB_TESTS[name].features} --release --locked --offline`,
          cwd: '.',
          env: LIB_TESTS[name].env,
        },
      });
      // The artifact tests of a hermetic crate (ARTIFACT_TESTS), uncached.
      const artifactTests = (name) => ({
        executor: 'nx:run-commands',
        cache: false,
        inputs: [...inputs, '{workspaceRoot}/tools/nx/rust-env.mjs', ...HERMETIC[name]],
        options: {
          command: `node tools/nx/rust-env.mjs -- cargo nextest run -p ${name} --release --locked --offline -E '${ARTIFACT_TESTS[name]}'`,
          cwd: '.',
        },
      });
      const projects = {};
      for (const root of read(ctx.workspaceRoot, f).workspace?.members ?? []) {
        const { name } = read(ctx.workspaceRoot, join(root, 'Cargo.toml')).package;
        projects[root] = {
          name,
          root,
          ...buildSourcesInput,
          tags: ['rust', ...(name in HERMETIC || name in LIB_TESTS ? ['rust-cached'] : [])],
          targets: {
            ...(!NO_TESTS.has(name) && { 'rust-tests': rustTests(name) }),
            ...(name in LIB_TESTS && { 'rust-tests-integration': rustTestsIntegration(name) }),
            ...(name in ARTIFACT_TESTS && { 'rust-tests-integration': artifactTests(name) }),
            ...(CLI[name] && {
              cli: cliTarget({ ...CLI[name], inputs: builtInputs(ctx.workspaceRoot, root, CLI[name].inputs) }),
            }),
            ...CRATE_TARGETS[name],
            ...GATE[name],
          },
        };
      }
      return [f, { projects }];
    }),
];

export const createDependencies = (_opts, ctx) => {
  const mods = Object.values(ctx.projects).filter((p) => p.tags?.includes('rust'));
  return mods.flatMap((p) => {
    const file = join(p.root, 'Cargo.toml');
    return pathDeps(ctx.workspaceRoot, p.root)
      .map((path) => mods.find((m) => m.root === path)?.name)
      .filter((target) => target && target !== p.name)
      .map((target) => ({ source: p.name, target, sourceFile: file, type: DependencyType.static }));
  });
};
