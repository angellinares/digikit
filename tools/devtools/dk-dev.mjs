#!/usr/bin/env node
// `mise run dk:dev`: the module and UI edit loop on the emulator, through the TypeScript of packages/test-support/src/dev/ (the code the tests and the workbench
// use). Builds the objects that changed, reloads a kept emulator daemon (a content module through the runtime's own reload, the runtime image by the emulator's byte
// swap, a service by a boot), presses the keys and writes frames. Usage and the options: `node tools/devtools/dk-dev.mjs --help`; docs/TESTING.md "Fast iteration".
import { main } from '../../packages/test-support/src/dev/cli.ts';

process.exit(await main(process.argv.slice(2)));
