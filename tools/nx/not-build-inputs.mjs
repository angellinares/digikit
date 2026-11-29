// The files that no build reads: unit-test sources, Markdown and Nx project files. One list of negated globs, appended to the inputs
// of the targets that build (CLIs, the daemons, the core objects and packs) and of the suites downstream of them, so an edit of such a
// file re-keys no build and selects no device or emulator suite. Proof of what a build reads: the cargo dep-info check
// (`node tools/nx/cargo-depfiles.mjs`), packages/patchkit/build.rs (its source hash skips `tests`), and the patchkit build,
// which takes its sources from `module.toml` and `#include` (tools/nx/pack-inputs.mjs).
// tools/devtools/emud_key.py (`is_not_build_input`) leaves out the same files from the daemon content key.
import { testSourceGlobs } from './test-source.mjs';

// Where a test directory is a unit-test source. The top-level `tests/` holds fixtures that builds do read (path dependencies of
// `runtime/core/src/rs`, `include_str!` of `tests/scenarios`), so it is no root here.
export const TEST_ROOTS = '{workspaceRoot}/{packages,modules,runtime,services,ports/bindings}';

/** Markdown (guides, READMEs, generated register tables) and Nx project files (a target edit changes the task's own hash). */
// Nx applies a `{workspaceRoot}` exclusion only to `{workspaceRoot}` globs: the files of a project and of its dependencies (`production`,
// `^production`) are cut by `{projectRoot}` globs, of which nx.json's `production` already leaves out tests, Markdown and test names.
export const NOT_DOCS_OR_CONFIG = ['!{workspaceRoot}/**/*.md', '!{workspaceRoot}/**/project.json'];

/** Test sources by name, in any project: `tests.rs`, `tests_*.rs`, `*_tests.rs`, `fake_*.rs`, which sit behind `#[cfg(test)]`
 * (`node tools/nx/test-source.mjs --check`). Safe for a suite that reads the data files of a project's `tests/` directory. */
export const NOT_TEST_NAMES = testSourceGlobs(TEST_ROOTS).filter((g) => !g.includes('/tests/**'));

/** A build input list leaves out the test directories as well (the `tests` entry of config/test-source-patterns.json). */
export const NOT_BUILD_INPUTS = [...testSourceGlobs(TEST_ROOTS), ...NOT_DOCS_OR_CONFIG];

/** A suite that reads the data of a project's `tests/` directory leaves out the names, the Markdown and the project files. */
export const NOT_SUITE_INPUTS = [...NOT_TEST_NAMES, ...NOT_DOCS_OR_CONFIG];

/** The named input of the files of a project that a build can read: `production` (nx.json: no tests, Markdown or test names) without the
 * Nx project file. A project config cuts the files of a project and of the projects it lists (`{ input, projects }`, `^input`) only
 * through the named input of that project, so every project that a build can reach defines it (tools/nx/modules.mjs, tools/nx/cargo.mjs). */
export const BUILD_SOURCES = 'buildSources';
export const buildSourcesInput = { namedInputs: { [BUILD_SOURCES]: ['production', '!{projectRoot}/project.json'] } };

/** The same for the files of the project that owns the target (`{projectRoot}/**` inputs of the rig suites). */
export const NOT_PROJECT_DOCS_OR_CONFIG = ['!{projectRoot}/**/*.md', '!{projectRoot}/project.json'];
