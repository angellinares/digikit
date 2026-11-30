// Rule `imports`: <dk/platform/ui.h> against sdk/sdk.toml against the runtime's `optional` list.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { lineOf, violation } from './violation.mjs';

const UI_FN = /^(?!typedef)[A-Za-z_][A-Za-z0-9_ *]*?\b(dk_ui_[a-z_]+)\(/gm;
const RT_MANIFEST = 'runtime/core/module.toml';
const sorted = (set) => [...set].sort();

export function checkImports(root) {
  const sdk = join(root, 'sdk/sdk.toml');
  const ui = join(root, 'sdk/include/dk/platform/ui.h');
  if (!existsSync(sdk)) return [];
  const sdkText = readFileSync(sdk, 'utf8');
  const imports = parse(sdkText).import ?? [];
  const out = [];
  // A service import without `kind` has its prototype generated into <dk/gen/imports.h>; the others are declared by hand in <dk/platform/ui.h>.
  const uiImports = new Set(
    imports.filter((i) => i.requires === 'core/ui' && (i.kind || !i.service)).map((i) => i.name),
  );
  if (existsSync(ui)) {
    const uiText = readFileSync(ui, 'utf8');
    const declared = new Set([...uiText.matchAll(UI_FN)].map((m) => m[1]));
    for (const n of sorted(declared).filter((x) => !uiImports.has(x))) {
      out.push(
        violation(
          `sdk/include/dk/platform/ui.h:${lineOf(uiText, `${n}(`)}`,
          'imports',
          `${n} is declared in <dk/platform/ui.h> but is no [[import]] of sdk/sdk.toml with requires = "core/ui"`,
          'add the [[import]] (with sig and absent), so a content module can call it',
        ),
      );
    }
    for (const n of sorted(uiImports).filter((x) => !declared.has(x))) {
      out.push(
        violation(
          `sdk/sdk.toml:${lineOf(sdkText, `name = "${n}"`)}`,
          'imports',
          `${n} is an import of core/ui but <dk/platform/ui.h> does not declare it`,
          'declare it in <dk/platform/ui.h> or remove the [[import]]',
        ),
      );
    }
  }
  const runtime = join(root, RT_MANIFEST);
  if (existsSync(runtime)) {
    const runtimeText = readFileSync(runtime, 'utf8');
    const optional = new Set((parse(runtimeText).object ?? []).flatMap((o) => o.optional ?? []));
    const needed = new Set(imports.filter((i) => i.requires).map((i) => i.name));
    for (const n of sorted(needed).filter((x) => !optional.has(x))) {
      out.push(
        violation(
          `${RT_MANIFEST}:${lineOf(runtimeText, 'optional')}`,
          'imports',
          `${n} is an import of another module but is not in the runtime's optional list`,
          'add it to `optional`, or patchkit cannot link the runtime when that module is missing',
        ),
      );
    }
  }
  return out;
}
