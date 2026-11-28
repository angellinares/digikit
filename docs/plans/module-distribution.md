# Module and service distribution

How modules, services and their Workbench pages reach users. [Module pages](workbench-module-ui.md), [Development guide](../DEVELOPMENT.md)

## Decisions

Agreed 2026-11-28 (second round, after [finding 160](../findings/160-browser-module-compile.md)).

- **The `.dkmod` is the unit people share.** It is the module's source package (the module folder without `build/`), so it already carries the page source in `workbench/`. `module:export` also adds a prebuilt, deterministic page bundle (plain JS), so an importer needs no TypeScript toolchain. Services are not shared this way: the app and the site ship their own `.dks` set, and a module names the services it needs by id and version.
- **One flow in the desktop app (both editions) and on the site.** Import keeps the `.dkmod` as a file in the user's library. Transfer lists imported `.dkmod` files beside the built files, in the same groups, each with its compatibility against the target's runtime and services shown before it is picked (the existing checks: service id and version, service ABI, port file, the runtime's `since` versions). Install transfers only the `.dkm` to the device, with the services it needs from the app's or site's set. The page stays on the computer, stored by module id, version and hash, and appears in the Modules group while the module is loaded on the target.
- **Compile on import, cached.** A `.dkmod` is compiled for each device when it is imported, and the `.dkm` is kept in a cache keyed by the `.dkmod` hash, the device, the runtime and SDK version and the toolchain; a runtime or SDK change rebuilds it. Errors and incompatibility show at import, and install is a transfer. The desktop app compiles with the native toolchain, the site with the toolchain as WebAssembly ([finding 160](../findings/160-browser-module-compile.md): byte-identical to native for every comparable fixture; about 7.2 MB brotli on first use, 0.5 to 2.4 s per module, about 1 to 1.3 GB browser memory while compiling).
- **The site publishes prebuilt files for official modules:** the `.dkm` for each device, the `.dks` services, the port files and one page bundle per module that has a page. Installing an official module downloads no toolchain and compiles nothing; the browser toolchain loads only when a user imports a `.dkmod`. The site does not publish `.dkmod` files (the source is in the repository).
- **Imported pages are third-party code.** A page from an imported `.dkmod` runs in a sandboxed iframe and reaches its module only through `ModuleChannel` over `postMessage`. Pages built into the app (the repository's modules) keep the in-process registry.
- **Desktop library folder:** the folder of imported `.dkmod` files is a setting in the Settings pane. The developer edition also lists the repository's modules; both editions run the same Transfer code, chosen by the edition's configuration, never by device.
- Firmware patching links the committed runtime objects in the browser (`patchkit.wasm`), because the user's firmware image cannot be published patched. Modules commit no objects; runtime and service objects stay committed (item 2).

## Work items

1. Generated-object merges (done): `.gitattributes` gives committed core objects the merge driver `generated-object`; `objects-check` forces the rebuild.
2. Deferred: keep committing core objects. The runtime and service objects are Rust built with `rustc_codegen_gcc` (`pk_toolchains codegen-gcc`), so a checkout or browser that does not change runtime Rust patches without that toolchain. About 30 readers name the committed paths (patchkit syspkg and size, the site's `bundle.json`, device test keys through `dist/bytes/core-objects.sha256`, `objects-check`, tests and Python tools), and the keys would depend on byte-identical builds across machines, which is unproven. Item 1 already removes the merge conflicts. First step if revisited: build the runtime objects on two lanes and compare bytes.
3. Library model (workbench-core, shared by the app and the site): a library entry is a built file or an imported `.dkmod`; each has a compatibility state for the target; the `.dkm` build cache and its key. `module:export` adds the page bundle. Unit tests with fakes.
4. Desktop import: the Settings folder, Transfer lists and imports `.dkmod` files, compile on import with the native toolchain, imported pages in a sandboxed iframe (a custom scheme, like the symbols catalog), the Modules group.
5. Site: the Pages deploy publishes `.dkm`, `.dks`, port files and page bundles of official modules; install stores the page in IndexedDB (`BlobStore`); the site's Modules group; `.dkmod` import compiled in the browser on import, cached.
6. Dropped: a service `.dkmod` (`type = "service"`). Services come from the app's or site's own set.

## Open

- **[O]** The site's Content-Security-Policy for sandboxed page iframes; the desktop app needs a custom scheme for them, like its symbols catalog.
- **[O]** Which runtime versions a published `.dkm` supports, and how the site picks among builds.
- **[O]** Browser compile of modules with `workbench.toml` (generated headers) is not covered by finding 160 yet, nor browsers other than Chromium.
- **[O]** Whether the page bundle in a `.dkmod` is trusted as shipped or rebuilt from its source on import in the developer edition.
