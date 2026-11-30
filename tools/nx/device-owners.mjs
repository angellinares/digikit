// Ownership-based device test selection of the merge gate (`test-subset.mjs --gate`, docs/TESTING.md "Nx gate").
// A device test is a mechanism test on fixtures (owned by the mechanism's project) or a behaviour test (owned by its service or module).
// A changed file selects tests by what owns it, with no tags and no list of ours:
//   1. A device file (devices/<stem>.toml, its companions) names a device: the halves of that device only (`devices` of the result).
//      A generated port file (`ports/<dev>-<version>.toml`) is the exception: the entries that differ from the base select the users of
//      their `ports/fw` declarations (rule 2), unless the change is outside the named entries (`wide`, port-entries.mjs).
//   2. A firmware declaration `ports/fw/<point>.toml` touches the projects of its `users`.
//   3. Any other file belongs to the project with the deepest root containing it (Nx's own rule, from the `nx graph` nodes: nested
//      projects win over their parents). Markdown and project.json files select nothing; a test source (config/test-source-patterns.json)
//      does not touch its project, it selects the tests that import it (rule 5).
//   4. A touched project P selects the device tests of P itself, of every project whose authored `implicitDependencies` name P (a test
//      project names its subject there) and of every record whose `modules` list P when P is a fixture project (tests/fixtures/modules/**); a loaded service or real module is not a subject.
//   5. A changed TypeScript file selects the device test files whose import closure holds it (a harness or test-support helper),
//      unless more than FAN_OUT_LIMIT device test files import it: such a hub file (a dk-session, test-support or devices source) selects
//      the fixed smoke set and the device tests whose project names the file's owning project in `implicitDependencies`, and the gate
//      prints it (`hubs`). A changed test file or a file in a record's `sources` selects that record.
//      A project.json edit is read as data (`projectJsonChange`): fields that cannot change what runs on the device (METADATA_FIELDS) are
//      dropped from base and head; an edit that is equal after that selects nothing and is returned in `metadataOnly`; a changed record
//      selects that record, any other difference (targets, unknown fields, a parse error) selects the whole project.
//   6. A changed path owned by no project, or by a project no test names, selects nothing and is returned in `unowned` / `quiet`,
//      for the gate to print.
// Conformance (`ownedConformance`): the modules whose own source changed. Nothing here forces a wide selection; the full tier
// (`--all-affected`, `test:full`) stays for that.
import { isTestSource } from './test-source.mjs';

export const DEVICES = ['dt2', 'dn2', 'st'];

// The most device test files one gate run selects before it asks for `--wide`; also the most device test files that may import a changed
// TypeScript file before it is a hub (rule 5).
export const FAN_OUT_LIMIT = 25;

export const stemOf = (file) =>
  file
    .split('/')
    .at(-1)
    .replace(/\.device\.test\.ts$/, '');

/** The project with the deepest root containing `file` (a `.` root owns nothing), or undefined. `projects`: [{ name, root }]. */
export const ownerOf = (file, projects) => {
  let best;
  for (const p of projects) {
    if (p.root === undefined || p.root === '.' || p.root === '') continue;
    if (file !== p.root && !file.startsWith(`${p.root}/`)) continue;
    if (!best || p.root.length > best.root.length) best = p;
  }
  return best;
};

// Markdown, project.json and a file below a test source rule select nothing as product of their project.
const isProduct = (file, root) => {
  const rel = file.slice(root.length + 1);
  return (
    !file.endsWith('.device.test.ts') && !file.endsWith('.md') && !file.endsWith('/project.json') && !isTestSource(rel)
  );
};

// The leaf targets of a record file, one per device: `test-device--<file>--<dev>`, or `test-device--<dev>` for a one-file project.
export const leavesOf = (file, targets) => {
  const have = new Set(targets);
  const stem = stemOf(file);
  return DEVICES.flatMap((dev) =>
    [`test-device--${stem}--${dev}`, `test-device--${dev}`].filter((t) => have.has(t)).slice(0, 1),
  );
};

// Fields of a project.json that cannot change what a device test runs: the record's tags, its incidental list (loaded, not exercised),
// its text-only reason (firmwareOnly), and the project's implicitDependencies (they name subjects: a subject edit moves selection of
// later changes, not the test).
export const METADATA_FIELDS = { record: ['tags', 'incidental', 'firmwareOnly'], project: ['implicitDependencies'] };

const canonical = (v) =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );

const recordKey = (rec) =>
  canonical(Object.fromEntries(Object.entries(rec).filter(([k]) => !METADATA_FIELDS.record.includes(k))));

const dropFields = (json) => {
  const rest = Object.fromEntries(Object.entries(json).filter(([k]) => !METADATA_FIELDS.project.includes(k)));
  const records = (json.metadata?.runtimeAcceptance ?? []).map(recordKey);
  if (rest.metadata) {
    rest.metadata = { ...rest.metadata };
    delete rest.metadata.runtimeAcceptance;
  }
  return { rest: canonical(rest), records };
};

/** What a project.json edit changes on the device: { metadataOnly: true } or { records: Set of canonical changed records, all: bool }.
 * `before`/`after`: file text or null (a new or deleted file). A parse error counts as a change of the whole project. */
export const projectJsonChange = (before, after) => {
  let a;
  let b;
  try {
    a = before === null ? null : dropFields(JSON.parse(before));
    b = after === null ? null : dropFields(JSON.parse(after));
  } catch {
    return { metadataOnly: false, all: true, records: new Set() };
  }
  if (!a || !b) return { metadataOnly: false, all: true, records: new Set() };
  if (a.rest !== b.rest) return { metadataOnly: false, all: true, records: new Set() };
  const old = new Set(a.records);
  const records = new Set(b.records.filter((r) => !old.has(r)));
  return { metadataOnly: !records.size && a.records.length === b.records.length, all: false, records };
};

// The names a record's subject is made of: its project, the authored implicit dependencies of the project, the modules it loads.
// A loaded module selects the test only when it is a fixture (tests/fixtures/modules/**): a service or real module a test loads is
// not its subject (most tests load machines.dks), the test names its subject in implicitDependencies.
const FIXTURE_ROOT = 'tests/fixtures/modules/';
const subjectNames = (project, rec, byName) =>
  new Set([
    project.name,
    ...(project.subjects ?? []),
    ...(rec.modules ?? []).filter((m) => byName.get(m)?.root?.startsWith(FIXTURE_ROOT)),
  ]);

/** Changed paths -> the device tests they select.
 * `projects`: [{ name, root, subjects (authored implicitDependencies), targets, metadata }] (the nodes of the Nx graph).
 * `opts.changed`: repository-relative changed files. `opts.closureOf(projectRoot, file)`: the import closure of a test file.
 * `opts.projectJsonOf(file)`: { before, after } texts of a changed project.json (null when absent); without it a project.json selects nothing.
 * `opts.portDevices(file)`: devices named by the changed entries of a firmware declaration file (`devices = [...]`; none for an entry of every device).
 * `opts.portUsers(file)`: project names of a firmware declaration file. `opts.portEntries(file)`: { users, wide } of a generated port file, or undefined. `opts.deviceOf(file)`: the device a device file names.
 * Returns { tests: [{ project, file, named, changed, dsp, targets }], mapped: [{ file, project }], devices: string[], unowned:
 * [{ file, why }], quiet: [{ file, project }] (owned by a project no test names), metadataOnly: [{ file, project }], covered: Set }. */
export const ownershipSelection = (
  projects,
  { changed, closureOf, portUsers, portEntries, portDevices, deviceOf, projectJsonOf },
) => {
  const byName = new Map(projects.map((p) => [p.name, p]));
  const touched = new Map(); // project name -> files
  const mapped = [];
  const unowned = [];
  const metadataOnly = [];
  const changedRecords = new Map(); // project name -> canonical changed records of its project.json
  const devices = new Set();
  const halfDevices = new Set(); // devices whose halves join the selected tests (a port entry of the device changed)
  const touch = (name, file) => touched.set(name, [...(touched.get(name) ?? []), file]);
  const touchPortUsers = (file, users, why) => {
    const known = users.filter((u) => byName.has(u));
    for (const u of known) touch(u, file);
    for (const u of users.filter((u) => !byName.has(u)))
      unowned.push({ file, why: `user ${u} of the port file is no project` });
    if (!users.length && why) unowned.push({ file, why });
    known.forEach((u) => mapped.push({ file, project: u }));
  };
  for (const file of changed) {
    const entries = portEntries?.(file);
    if (entries && !entries.wide) {
      const dev = deviceOf?.(file);
      if (dev) halfDevices.add(dev);
      touchPortUsers(file, entries.users);
      continue;
    }
    const device = deviceOf?.(file);
    if (device) {
      devices.add(device);
      mapped.push({ file, project: `device ${device}` });
      continue;
    }
    if (/^ports\/fw\/[^/]+\.toml$/.test(file)) {
      for (const d of portDevices?.(file) ?? []) halfDevices.add(d);
      touchPortUsers(file, portUsers?.(file) ?? [], 'the port file names no users');
      continue;
    }
    const owner = ownerOf(file, projects);
    if (!owner) {
      if (!file.endsWith('.md')) unowned.push({ file, why: 'no project owns it' });
      continue;
    }
    mapped.push({ file, project: owner.name });
    if (file === `${owner.root}/project.json` && projectJsonOf) {
      const { before, after } = projectJsonOf(file);
      const change = projectJsonChange(before, after);
      if (change.metadataOnly) metadataOnly.push({ file, project: owner.name });
      else if (change.all) touch(owner.name, file);
      else changedRecords.set(owner.name, { file, records: change.records });
      continue;
    }
    if (isProduct(file, owner.root)) touch(owner.name, file);
  }
  // A changed TypeScript source imported by more than FAN_OUT_LIMIT device test files is a hub: smoke and the tests naming its owner.
  const tsAll = changed.filter((f) => f.endsWith('.ts') && !f.endsWith('.device.test.ts'));
  const hubs = [];
  const hubFiles = new Set();
  if (closureOf && tsAll.length) {
    const importers = new Map(tsAll.map((f) => [f, new Set()]));
    for (const project of projects)
      for (const rec of project.metadata?.runtimeAcceptance ?? [])
        for (const f of rec.files ?? []) {
          const closure = new Set(closureOf(project.root, f));
          for (const c of tsAll) if (closure.has(c)) importers.get(c).add(`${project.name} ${f}`);
        }
    for (const [file, set] of importers) {
      if (set.size <= FAN_OUT_LIMIT) continue;
      const owner = ownerOf(file, projects);
      const namers = owner ? projects.filter((p) => (p.subjects ?? []).includes(owner.name)) : [];
      hubs.push({ file, count: set.size, project: owner?.name, namers: namers.map((p) => p.name) });
      hubFiles.add(file);
    }
  }
  const tsChanged = tsAll.filter((f) => !hubFiles.has(f));
  const covered = new Set();
  const tests = [];
  for (const project of projects) {
    const { name, root, targets } = project;
    for (const rec of project.metadata?.runtimeAcceptance ?? []) {
      const via = new Set();
      for (const [p, files] of touched) if (subjectNames(project, rec, byName).has(p)) files.forEach((f) => via.add(f));
      const edited = changedRecords.get(name);
      if (edited?.records.has(recordKey(rec))) via.add(edited.file);
      const own = [...(rec.files ?? []).map((f) => `${root}/${f}`), ...(rec.sources ?? [])];
      changed.filter((f) => own.includes(f)).forEach((f) => via.add(f));
      for (const hub of hubs) if (hub.namers.includes(name)) via.add(hub.file);
      if (closureOf && tsChanged.length)
        for (const f of rec.files ?? []) {
          const closure = new Set(closureOf(root, f));
          tsChanged.filter((c) => closure.has(c)).forEach((c) => via.add(c));
        }
      if (!via.size) continue;
      via.forEach((f) => covered.add(f));
      for (const file of rec.files ?? []) {
        const leaves = leavesOf(file, targets);
        if (leaves.length) {
          tests.push({
            project: name,
            file,
            named: [],
            changed: [...via],
            dsp: rec.dsp ?? 'zero',
            targets: leaves,
            everyDevice: rec.everyDevice === true,
          });
        }
      }
    }
  }
  // A touched project no device test names: printed, because a silent drop looks like a pass.
  const quiet = [...touched].flatMap(([project, files]) =>
    files.filter((f) => !covered.has(f)).map((file) => ({ file, project })),
  );
  hubs.forEach((h) => covered.add(h.file));
  const hubNotes = hubs.map(
    (h) =>
      `${h.file}: imported by ${h.count} device test files (limit ${FAN_OUT_LIMIT}), a hub: selects the smoke set and the ${tests.filter((t) => t.changed.includes(h.file)).length} device test files of the projects naming ${h.project ?? 'no project'}`,
  );
  return {
    tests,
    mapped,
    devices: [...devices],
    halfDevices: [...halfDevices],
    unowned,
    quiet,
    metadataOnly,
    covered,
    hubs,
    hubNotes,
  };
};

/** The `project:test-conformance` tasks among `affected` of the modules whose own source changed (deepest owner, product files). */
export const ownedConformance = (affected, projects, changed) => {
  const roots = new Map(projects.map((p) => [p.name, p.root]));
  const owned = new Set(
    changed
      .map((file) => ownerOf(file, projects))
      .filter(Boolean)
      .map((p) => p.name),
  );
  return [...affected].filter((id) => {
    if (!id.endsWith(':test-conformance')) return false;
    const name = id.slice(0, -':test-conformance'.length);
    const root = roots.get(name);
    return (
      root !== undefined &&
      owned.has(name) &&
      changed.some((f) => ownerOf(f, projects)?.name === name && isProduct(f, root))
    );
  });
};
