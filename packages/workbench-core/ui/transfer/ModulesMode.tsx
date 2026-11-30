// Transfer page, Modules mode. On your computer: the modules of the library (the repository's, listed from their manifests, and the imported ones) in their groups, and "Add .dkm" or a drop for a module from outside it. On device: what the card holds. The page speaks the
// upload protocol itself, in TypeScript (packages/workbench-core/src/modules), over the selected target; no process is started. Install compiles the ticked source
// modules for the device (the bundled WebAssembly compiler), then uploads and verifies each ticked module on the card; that is all. The device's selection is the device's own: the user selects the module
// in MODULES on the device, then applies and restarts there. Restart only restarts the device and reports what loaded. Delete removes the
// ticked files from the card; a loaded module stays loaded until the restart.
import WaitNotice from './WaitNotice';
import { For, Show, createMemo, createSignal, onCleanup, type JSX } from 'solid-js';
import CopyErrorButton from '../components/CopyErrorButton';
import Segmented, { type SegmentedOption } from '../components/Segmented';
import { errorLine, formatBytes } from '../../src/modules/backend';
import {
  ListRow,
  LocalPane,
  type DependencyItem,
  DevicePane,
  SelectAll,
  createConfirm,
  DeleteButton,
  writing,
  type ChipStatus,
  type PageCtx,
} from './TransferParts';
import { pageOpenActions, type ModulePageLinks } from '../../src/module-ui/page-open-action';
import { bootSelectionText } from '../../src/transfer/boot-selection';
import { LIVE_LABEL, liveActions, liveResult, serviceAction, type LiveOp } from '../../src/transfer/live-ops';
import { portLine, unusedServices, unusedServicesText } from '../../src/transfer/pane-groups';
import { activateSystemPackage } from '../../src/runtime/activate-system-package';
import { noteActivity } from '../../src/transfer/activity';
import { readLibrary } from '../../src/transfer/read-library';
import { runLibrary } from '../../src/transfer/run-library';
import ModuleFilesArea from './ModuleFilesArea';
import type { ModuleFileClient } from '@digi/module-ui';
import { useTransferApp } from '../../src/transfer/app-context';
import { createPaneSelect } from '../../src/transfer/pane-select';
import SplitPane from './SplitPane';
import {
  applyEvent,
  applyVerified,
  available,
  visibleRefusals,
  countLabel,
  DONE_ON_CARD,
  deleteDoneText,
  deletePaths,
  dependencyBadge,
  dependencyItems,
  deviceGroups,
  deviceTags,
  eventText,
  installModules,
  installServices,
  serviceRefusalText,
  serviceRefusalRecovery,
  installOutcome,
  localTags,
  installBytes,
  spaceError,
  rowKey,
  rowStatus,
  startProgress,
  type TransferEvent,
  type TransferRow,
} from '../../src/transfer/transfer-core';
import './target-select.css';
import { deviceNameOf, deviceNamesText } from '../../src/data/device-profiles';

/** `onFlash`: starts the one-click Flash flow (the host page gives it); `onEmulator`: opens the Emulator page; `pages`: the sidebar pages of loaded modules (a loaded row with a page gets Open). */
export default function ModulesMode(props: {
  ctx: PageCtx;
  onFlash?: () => void;
  onEmulator?: () => void;
  pages?: ModulePageLinks;
}): JSX.Element {
  const { busy, run, setError } = props.ctx;
  const app = useTransferApp();
  const { env } = app;
  const transferBackend = app.backend;
  const {
    browseDevice,
    browsing,
    delTicks,
    lastView,
    jobProgress,
    libraryError,
    liveResults,
    setLiveResults,
    progress,
    readingAfterJob,
    setBrowseDevice,
    setDelTicks,
    setLog,
    setProgress,
    setShowTests,
    setSourceId,
    setTicks,
    setVerified,
    showTests,
    ticks,
    verified,
  } = app.state;
  let input: HTMLInputElement | undefined;
  const coreOnly = () => lastView()?.coreOnly === true && !browsing();
  const systemPackage = env.extras?.systemPackage;
  const emulatorBusy = () => app.target.target().kind === 'emulator' && app.jobs.busy('emulator');

  const installSystemPackage = () =>
    run('Installing system package', async () => {
      if (!systemPackage || !coreOnly()) return;
      setLog([]);
      setProgress(undefined);
      const binding = app.target.bindSession();
      const install = async () => {
        const pkg = await systemPackage();
        const controller = new AbortController();
        const unbind = binding.beforeLeave(async () => controller.abort());
        try {
          await activateSystemPackage(await binding.session(), pkg, {
            repair: true,
            check: binding.check,
            signal: controller.signal,
            progress: jobProgress,
          });
        } finally {
          unbind();
        }
      };
      if (binding.target.kind === 'emulator')
        await app.jobs.runJob('Installing system package', { group: 'emulator' }, install);
      else await install();
      setLog(['System package verified and active.']);
    });

  const onEvent = (e: TransferEvent) => {
    noteActivity();
    const p = progress();
    if (p) setProgress(applyEvent(p, e));
    setVerified(applyVerified(verified(), e));
    if (e.event !== 'result' && e.event !== 'progress') {
      const text = eventText(e);
      setLog((l) => [...l, text]);
      env.logJob({ group: 'target', level: 'info', text });
    }
  };
  /** Run a transfer job with a progress bar: an error shows on the bar and is thrown on; `done` is the text after a success. */
  const job = async (work: () => Promise<void>, done: () => string) => {
    setLog([]);
    try {
      await work();
    } catch (e) {
      const p = progress();
      if (p) setProgress({ ...p, message: errorLine(e) });
      throw e;
    }
    const p = progress();
    if (p) setProgress({ ...p, message: done() });
  };
  const [loadAtBoot, setLoadAtBoot] = createSignal(false);
  const install = () =>
    run('Installing', async () => {
      const v = lastView();
      if (!v || coreOnly()) return;
      const refusal = spaceError(installBytes(v, ticks()), v.usage?.free ?? v.free_bytes);
      if (refusal) throw new Error(refusal);
      const modules = installModules(v, ticks());
      const services = installServices(v, ticks());
      setProgress(
        startProgress(
          modules,
          false,
          Object.fromEntries(v.modules.filter((r) => r.id).map((r) => [r.id as string, r.file_size])),
          services,
        ),
      );
      let done = DONE_ON_CARD;
      await job(
        async () => {
          const res = await transferBackend.install(modules, onEvent);
          const out = installOutcome(res, DONE_ON_CARD);
          if ('error' in out) throw new Error(out.error);
          done = out.message;
          if (loadAtBoot()) {
            const refused = new Set([...res.refused.map((x) => x.module), ...res.failed]);
            const paths = v.modules
              .filter((r) => r.id && modules.includes(r.id) && !refused.has(r.id))
              .map((r) => r.path);
            if (paths.length) {
              const sel = await transferBackend.addToBootSelection(paths, onEvent);
              done = `${out.message} ${bootSelectionText(sel)}`;
              if (sel.failed.length) throw new Error(done);
            }
          }
        },
        () => done,
      );
      setTicks(new Set<string>());
    });
  const restart = () =>
    run('Restarting', async () => {
      setProgress(startProgress([], true));
      setLog([]);
      try {
        await transferBackend.restart(onEvent);
      } catch (e) {
        const p = progress();
        if (p) setProgress({ ...p, message: errorLine(e) });
        throw e;
      }
      setVerified({});
    });
  // the site keeps added files in the list (to install from there); the desktop puts them on the card at once
  const addToList = () => env.library.addFiles?.bind(env.library);
  // what the library is doing that takes a while (building its modules, adding and compiling a package), shown under the buttons
  const [libraryNote, setLibraryNote] = createSignal<string>();
  const unsubscribe = env.library.onNote?.(setLibraryNote);
  onCleanup(() => unsubscribe?.());
  // The desktop and the site keep an added file in the library (local work: a `library` job, whatever the target does); without that, Add puts it on the card (a target job).
  const addFiles = (files: File[]) => {
    const add = addToList();
    const picked = (list: File[]) => list.filter((f) => (add ? /\.dkmod?$/i : /\.dkm$/i).test(f.name));
    const read = async (list: File[]) =>
      Promise.all(list.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    const refusal = add ? 'Only .dkm and .dkmod files can be added.' : 'Only .dkm files can be added.';
    if (add)
      return runLibrary(app, 'Adding', async () => {
        const list = picked(files);
        if (!list.length) throw new Error(refusal);
        return add(await read(list));
      });
    return run('Uploading', async () => {
      const list = picked(files);
      if (!list.length) {
        setError(refusal);
        return;
      }
      setLog(await transferBackend.add(await read(list)));
    });
  };

  /** The ticked library rows the user imported: the only ones Remove acts on (repository modules are not removable). */
  const removablePaths = () => {
    const v = lastView();
    const can = env.library.removable?.bind(env.library);
    return v && can
      ? v.modules.filter((r) => ticks().has(rowKey(r)) && can(r.entry ?? r.path)).map((r) => r.entry ?? r.path)
      : [];
  };
  const removeImported = () => {
    const paths = removablePaths();
    const remove = env.library.removeFiles?.bind(env.library);
    if (!paths.length || !remove) return;
    setTicks(new Set<string>());
    return runLibrary(app, paths.length === 1 ? 'Removing 1 module' : `Removing ${paths.length} modules`, () =>
      remove(paths),
    );
  };

  const confirm = createConfirm();
  const nDelete = () => {
    const v = lastView();
    return v ? deletePaths(v, delTicks()).length : 0;
  };
  const removeSelected = () =>
    run('Deleting', async () => {
      const v = lastView();
      if (!v) return;
      const paths = deletePaths(v, delTicks());
      setProgress(startProgress(paths, false));
      await job(
        () => transferBackend.remove(paths, onEvent),
        () => deleteDoneText(v, paths),
      );
      setDelTicks(new Set<string>());
    });
  /** The Source link of a library row, where the site has the module's source. */
  const sourceAction = (r: TransferRow) => {
    const id = r.id;
    const src = env.source;
    return id && src?.files(id).length
      ? { label: 'Source', title: `Show the source of ${id}`, onClick: () => setSourceId(id) }
      : undefined;
  };
  const label = (r: TransferRow) => r.label ?? r.name;
  const ticked = () => {
    const v = lastView();
    return v ? installModules(v, ticks()).length : 0;
  };
  /** The rows that the select-all boxes tick: every visible library module, and every file of the device that can be deleted. */
  const localKeys = () => {
    const v = lastView();
    return v ? available(v, showTests()).flatMap((g) => g.rows.filter((r) => r.id).map(rowKey)) : [];
  };
  const refusals = createMemo(() => {
    const v = lastView();
    return v ? visibleRefusals(v, showTests()) : [];
  });
  const recovery = createMemo(() => serviceRefusalRecovery(refusals(), app.target.target().kind));
  const recoveryAction = () => {
    const action = recovery()?.action;
    return action === 'emulator' ? props.onEmulator : action === 'flash' ? props.onFlash : undefined;
  };
  const refusalMessages = createMemo(() => [
    ...refusals().map(serviceRefusalText),
    ...(recovery() ? [recovery()!.hint] : []),
  ]);
  // the same groups as "On your computer", plus "Not in library"
  const deviceGroupRows = createMemo(() => {
    const v = lastView();
    return v ? deviceGroups(v, progress(), busy() === 'Installing') : [];
  });
  const deviceKeys = () =>
    deviceGroupRows()
      .flatMap((g) => g.rows)
      .filter((r) => r.on_card !== 'no')
      .map((r) => r.path);
  const unused = createMemo(() => {
    const v = lastView();
    return v ? unusedServices(v) : { paths: [], verified: true };
  });
  const port = createMemo(() => {
    const v = lastView();
    return v ? portLine(v) : undefined;
  });
  /** The platform modules the manifest of the module at `path` requires: what an E_IMPORT of its live change names. */
  const platformRequiresOf = (path: string): readonly string[] =>
    lastView()?.modules.find((r) => r.path === path)?.platform_requires ?? [];
  /** One live change of a module or service file on the card: one click, no confirm; the result stays on the row, then the card is read again. */
  const live = (op: LiveOp, path: string) =>
    run(`${LIVE_LABEL[op]}ing`, async () => {
      const out = await transferBackend.live(op, [path]);
      setLiveResults({ ...liveResults(), [path]: liveResult(op, path, out, platformRequiresOf(path)) });
    });
  /** Add one module to the boot selection (the old entries stay), restart and report what loaded: for a Load that needs a boot. */
  const addToBoot = (paths: string[]) =>
    run('Restarting', async () => {
      setProgress(startProgress([], true));
      setLog([]);
      try {
        const r = await transferBackend.addToBootSelection(paths, onEvent);
        setLog([bootSelectionText(r)]);
        if (r.failed.length) throw new Error(bootSelectionText(r));
      } catch (e) {
        const p = progress();
        if (p) setProgress({ ...p, message: errorLine(e) });
        throw e;
      }
      setLiveResults({});
      setVerified({});
    });
  const bootAction = (path: string) => ({
    label: 'Add to boot selection and restart',
    title:
      'Select the module for the next boot with the modules already selected, restart the device and check that it loaded',
    disabled: !!busy(),
    onClick: () => void addToBoot([path]),
  });
  const rowActions = (op: LiveOp, path: string) => ({
    label: LIVE_LABEL[op],
    title:
      op === 'reload'
        ? 'Load the file on the card again without a restart'
        : op === 'unload'
          ? 'Unload the module without a restart (its file stays on the card)'
          : 'Load the module from the card without a restart',
    disabled: !!busy(),
    onClick: () => void live(op, path),
  });
  /** The popover lines of a module on the card: each service, with its Reload and the last result. */
  const cardDependencies = (r: TransferRow) => {
    const badge = dependencyBadge(r.card_services, r.platform_requires);
    if (!badge) return undefined;
    const items: DependencyItem[] = dependencyItems(r.card_services, r.platform_requires).map((it, i) => {
      const sv = (r.card_services ?? [])[i];
      const act = sv && serviceAction(sv);
      return {
        line: it.line,
        ...(act
          ? { action: { ...rowActions(act.op, act.path), title: `Reload the ${sv?.label} file on the card` } }
          : {}),
        ...(act && liveResults()[act.path] ? { result: liveResults()[act.path] } : {}),
      };
    });
    return { ...badge, items };
  };
  // the same selection model as the Samples lists: click, Shift, Cmd or Ctrl, a marquee, Cmd+A, Esc (no folders here)
  const lsel = createPaneSelect({
    keys: localKeys,
    selected: ticks,
    set: setTicks,
    disabled: () => writing(busy()),
  });
  const dsel = createPaneSelect({
    keys: deviceKeys,
    selected: delTicks,
    set: (next) => {
      setDelTicks(next);
      confirm.stop();
    },
    disabled: () => writing(busy()),
  });
  const status = (r: TransferRow): ChipStatus | undefined => {
    const st = rowStatus(progress(), verified(), r.path);
    return st?.kind === 'uploading' ? { kind: 'uploading', sent: st.sent, bytes: st.bytes } : st;
  };

  /** `service` or `module` while an install with services runs (the column is empty otherwise). */
  const phase = (r: TransferRow): string | undefined => {
    const steps = progress()?.modules ?? [];
    if (!steps.some((m) => m.kind === 'service')) return undefined;
    return steps.find((m) => m.path === r.path)?.kind ?? (r.path.endsWith('.dks') ? 'service' : 'module');
  };

  // The module whose row was clicked. The tick stays install/delete only: a row whose module has a [files] table is selected by a click
  // without being ticked; its files area shows under the lists. A card-only row has the module id when its header is known (the header name).
  const [selectedId, setSelectedId] = createSignal<string>();
  const filesId = (r: TransferRow) => {
    const id = r.id ?? (r.known ? r.name : undefined);
    return id && env.moduleFiles?.(id) ? id : undefined;
  };

  function moduleFiles(id: string): ModuleFileClient {
    return {
      list: () => app.backend.listModuleFiles(id),
      read: (name) => app.backend.readModuleFile(id, name),
      send: (name, bytes, progress) => app.backend.putModuleFile(id, name, bytes, progress),
      remove: (name) => app.backend.removeModuleFile(id, name),
    };
  }

  const browseOptions = (): SegmentedOption<string>[] =>
    (env.libraryDevices ?? []).map((d) => ({ id: d, label: deviceNameOf(d) }));

  const { libraryOnly } = app.target;
  const localOnly = () => libraryOnly() || browsing() || !lastView();
  const lists = (
    <SplitPane id="transfer">
      <LocalPane
        onDrop={(f) => {
          if (addToList() || (!coreOnly() && !localOnly())) void addFiles(f);
        }}
        select={lsel}
        selectAll={
          <SelectAll
            label="Select all modules to install"
            keys={localKeys()}
            ticked={ticks()}
            disabled={!!busy()}
            onChange={setTicks}
          />
        }
        actions={
          <>
            <Show when={browsing()}>
              <Segmented
                label="Show modules for"
                options={browseOptions()}
                value={browseDevice()}
                onChange={(d) => {
                  setBrowseDevice(d);
                  void readLibrary(app);
                }}
              />
            </Show>
            <input
              ref={input}
              type="file"
              accept={addToList() ? '.dkm,.dkmod' : '.dkm'}
              multiple
              hidden
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = '';
                void addFiles(files);
              }}
            />
            <button
              type="button"
              class="act small"
              disabled={addToList() ? false : !!busy() || coreOnly() || localOnly()}
              title={
                addToList()
                  ? 'Add module files from your computer to this list, then install them'
                  : 'Put a module from outside the library on the device'
              }
              onClick={() => input?.click()}
            >
              {addToList() ? 'Import .dkm / .dkmod…' : 'Import .dkm…'}
            </button>
            <Show when={env.library.removeFiles}>
              <button
                type="button"
                class="act small"
                disabled={removablePaths().length === 0}
                title="Move the ticked imported modules to the Trash (modules of the repository stay)"
                onClick={() => void removeImported()}
              >
                Remove
              </button>
            </Show>
            <span class="drop">or drop files</span>
            <Show when={lastView()?.modules.some((r) => r.test)}>
              <label class="tests toggle">
                <input
                  type="checkbox"
                  role="switch"
                  checked={showTests()}
                  onChange={(e) => setShowTests(e.currentTarget.checked)}
                />{' '}
                show test modules
              </label>
            </Show>
            <label
              class="tests toggle"
              title="After the upload, add the modules to the boot selection (the modules already selected stay), restart and check they loaded"
            >
              <input
                type="checkbox"
                role="switch"
                checked={loadAtBoot()}
                onChange={(e) => setLoadAtBoot(e.currentTarget.checked)}
              />{' '}
              load at boot
            </label>
            <button
              type="button"
              class="act primary"
              disabled={!!busy() || ticked() === 0 || localOnly()}
              title={
                browsing()
                  ? `Connect a ${deviceNamesText('or')} running the digikit runtime to install`
                  : ticked()
                    ? 'Build, upload and verify the ticked modules on the device; select them in MODULES on the device'
                    : 'Tick a module to install'
              }
              onClick={() => void install()}
            >
              {busy() === 'Installing' ? 'Installing…' : countLabel('Install', ticked())}
            </button>
          </>
        }
      >
        <Show when={lastView()} fallback={<p class="empty">{busy() ? `${busy()}…` : 'No module list yet.'}</p>}>
          {(v) => (
            <>
              <Show when={refusalMessages().length}>
                <div class="err refusals" role="alert">
                  <div class="msg">
                    <For each={refusalMessages()}>{(message) => <div>{message}</div>}</For>
                  </div>
                  <CopyErrorButton text={refusalMessages().join('\n')} />
                  <Show when={recoveryAction()}>
                    <button type="button" class="act small" disabled={!!busy()} onClick={() => recoveryAction()?.()}>
                      {recovery()?.label}
                    </button>
                  </Show>
                </div>
              </Show>
              <For each={available(v(), showTests())}>
                {(g) => (
                  <div class="group">
                    <h4>{g.group}</h4>
                    <Show
                      when={g.rows.length}
                      fallback={<p class="empty">{g.group === 'Effects' ? 'No run-time effects yet.' : 'None.'}</p>}
                    >
                      <ul class="rows">
                        <For each={g.rows}>
                          {(r) => (
                            <ListRow
                              rowKey={rowKey(r)}
                              selected={ticks().has(rowKey(r)) || (!!filesId(r) && selectedId() === filesId(r))}
                              onSelect={
                                r.id
                                  ? (e) => {
                                      const f = filesId(r);
                                      if (f) setSelectedId(f);
                                      else {
                                        setSelectedId(undefined);
                                        lsel.click(rowKey(r), e);
                                      }
                                    }
                                  : undefined
                              }
                              check={{
                                label: `Install ${label(r)}`,
                                checked: ticks().has(rowKey(r)),
                                disabled: writing(busy()),
                                onChange: () => lsel.tick(rowKey(r)),
                              }}
                              name={label(r)}
                              title={r.id ?? r.path}
                              tags={localTags(r)}
                              dependencies={dependencyBadge(r.services, r.platform_requires)}
                              version={r.version ?? ''}
                              size={r.file_size ? formatBytes(r.file_size) : '—'}
                              action={sourceAction(r)}
                            />
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                )}
              </For>
            </>
          )}
        </Show>
      </LocalPane>

      <Show when={!env.targets.inHeader || !localOnly()} fallback={<section class="col" aria-label="On device" />}>
        <DevicePane
          ctx={props.ctx}
          select={dsel}
          selectAll={
            <SelectAll
              label="Select all files to delete"
              keys={deviceKeys()}
              ticked={delTicks()}
              disabled={!!busy()}
              onChange={(next) => {
                setDelTicks(next);
                confirm.stop();
              }}
            />
          }
          actions={
            <>
              <DeleteButton
                n={browsing() || coreOnly() ? 0 : nDelete()}
                busy={busy()}
                confirming={confirm.confirming()}
                title="Delete the ticked files from the device (a loaded module stays loaded until the next restart)"
                onClick={() => confirm.click(() => void removeSelected())}
              />
              <button
                type="button"
                class="act"
                disabled={!!busy() || !lastView() || browsing() || coreOnly()}
                title="RESTART the device (it loads what its MODULES menu has selected)"
                onClick={() => void restart()}
              >
                {busy() === 'Restarting' ? 'Restarting…' : 'Restart'}
              </button>
            </>
          }
        >
          <Show when={libraryNote()}>
            {(text) => (
              <p class="wait" role="status">
                <span>{text()}</span>
              </p>
            )}
          </Show>
          <Show when={libraryError()}>
            {(text) => (
              <p class="err" role="alert">
                <span class="msg">{text()}</span>
                <CopyErrorButton text={text()} />
              </p>
            )}
          </Show>
          <WaitNotice active={!!busy()} cancel={busy() !== 'Installing' && !readingAfterJob()} />
          <Show when={lastView()}>
            <Show when={port()}>
              {(pl) => (
                <p
                  class="unused-services port-line"
                  classList={{ ok: pl().state === 'ok' }}
                  role="status"
                  title="The port file lets services run on the connected firmware"
                >
                  <span>{pl().text}</span>
                  <Show when={pl().stale.length}>
                    <button
                      type="button"
                      class="rowlink"
                      disabled={writing(busy())}
                      title="Tick the port files for another firmware for Delete"
                      onClick={() => {
                        setDelTicks(new Set(pl().stale));
                        confirm.stop();
                      }}
                    >
                      Select for delete
                    </button>
                  </Show>
                </p>
              )}
            </Show>
            <Show when={unused().paths.length}>
              <p class="unused-services" role="status">
                <span>{unusedServicesText(unused())}</span>
                <button
                  type="button"
                  class="rowlink"
                  disabled={writing(busy())}
                  title="Tick these files for Delete"
                  onClick={() => {
                    setDelTicks(new Set(unused().paths));
                    confirm.stop();
                  }}
                >
                  Select for delete
                </button>
              </p>
            </Show>
            <Show
              when={deviceGroupRows().length}
              fallback={
                <p class="empty">
                  {browsing()
                    ? `Connect a ${deviceNamesText('or')} to see what is on it.`
                    : 'The device holds no modules.'}
                </p>
              }
            >
              <For each={deviceGroupRows()}>
                {(g) => (
                  <div class="group">
                    <h4>{g.group}</h4>
                    <ul class="rows">
                      <For each={g.rows}>
                        {(r) => (
                          <ListRow
                            rowKey={r.on_card === 'no' ? undefined : r.path}
                            selected={delTicks().has(r.path) || (!!filesId(r) && selectedId() === filesId(r))}
                            onSelect={
                              r.on_card === 'no'
                                ? undefined
                                : (e) => {
                                    const f = filesId(r);
                                    if (f) setSelectedId(f);
                                    else {
                                      setSelectedId(undefined);
                                      dsel.click(r.path, e);
                                    }
                                  }
                            }
                            check={
                              r.on_card === 'no'
                                ? undefined
                                : {
                                    label: `Delete ${label(r)}`,
                                    checked: delTicks().has(r.path),
                                    disabled: writing(busy()),
                                    onChange: () => dsel.tick(r.path),
                                  }
                            }
                            name={label(r)}
                            title={r.path}
                            tags={deviceTags(r, lastView()?.capacity)}
                            dependencies={cardDependencies(r)}
                            live={{
                              actions: [
                                ...liveActions(r).map((op) => rowActions(op, r.path)),
                                ...(liveResults()[r.path]?.needsBoot ? [bootAction(r.path)] : []),
                                ...pageOpenActions(r, props.pages),
                              ],
                              result: liveResults()[r.path],
                            }}
                            version={r.version ?? ''}
                            size={formatBytes(r.card_size ?? r.file_size)}
                            status={status(r)}
                            phase={phase(r)}
                          />
                        )}
                      </For>
                    </ul>
                  </div>
                )}
              </For>
            </Show>
          </Show>
        </DevicePane>
      </Show>
    </SplitPane>
  );

  return (
    <>
      <Show when={coreOnly()}>
        <div class="err" role="status">
          <span class="msg">
            Workbench cannot read module support on this target.
            <Show when={systemPackage}> Install the system package to restore module support.</Show>
          </span>
          <Show when={systemPackage}>
            <button
              type="button"
              class="act small"
              disabled={!!busy() || emulatorBusy()}
              onClick={() => void installSystemPackage()}
            >
              Install system package
            </button>
          </Show>
        </div>
      </Show>
      {lists}
      <Show when={!localOnly() && !coreOnly() && selectedId()} keyed>
        {(id) => (
          <Show when={env.moduleFiles?.(id)}>
            {(spec) => (
              <ModuleFilesArea
                ctx={props.ctx}
                id={id}
                spec={spec()}
                files={moduleFiles(id)}
                refresh={lastView}
                prepareSend={async () => {
                  if (lastView()?.modules.find((row) => row.id === id)?.on_card === 'no') {
                    await app.backend.install([id], () => {});
                  }
                }}
              />
            )}
          </Show>
        )}
      </Show>
    </>
  );
}
