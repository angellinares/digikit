import { emulatorRead, pollUntil, readViewStack, readWord, viewStackFacts, type Device, type Session } from '@digi/test-support';
import { expect, test } from 'vitest';
import { cardRig } from '@digi/regression/runtime/card-rig.ts';
import { RT } from '@digi/regression/runtime/runtime-roots.ts';
import { FIRMWARE, describeOn } from '@digi/regression/runtime/devices.ts';
import { pickSine, type Rt } from '@digi/regression/runtime/panel-waits.ts';
import { dynType, trackType } from '@digi/regression/runtime/project-kit.ts';
import { tableSymbols } from './machines-kit.ts';

/**
 * The SRC page of a run-time machine on the Digitakt II has ONE page (finding 50, "One SRC page for an added machine"): `core/rows` hooks `SourcePageView::vfunc_4` and cuts the
 * view's page vector to one entry for a type from `machines.first` up, so the page dots are not drawn, SRC again, UP and DOWN do not flip, and the page index stays 0. The stock sample
 * machines (SAMPLE, WERP, REPITCH: types 0, 1, 3) keep their two pages, also on the track that held a run-time machine before. Port of the Python scenario `pages-dyn-pluck`
 * (docs/plans/ledgers/pages-dyn-pluck.md). The state is read from the view object (page vector and index of the top view), which is what the dots, the page keys and the sample view
 * follow; a device test because only the firmware's view code shows it. The encoders of the page are covered by `machine-rows-dt2.device.test.ts`.
 */
const ID = 'test/sine';
/** `ParameterPageView` fields (finding 50, "The page list is a vector per view"): the page vector's begin and end pointers (4-byte entries) and the current page index. */
const PAGES_BEGIN = 0x7c;
const PAGES_END = 0x80;
const PAGE_INDEX = 0x90;
/** The stock machines that have a sample view on a second page, and the list positions (from the top of the SRC list) that reach them. */
const STOCK_SAMPLE_TYPES = [0, 1, 3];
const STOCK_POSITIONS = [0, 1, 2, 3, 4, 5, 6];

async function pageState(session: Session): Promise<{ pages: number; index: number }> {
  const read = emulatorRead(session);
  const facts = viewStackFacts(session.options.device as Device);
  if (!facts) throw new Error('no [ui] facts');
  const [top] = await readViewStack(read, facts);
  if (!top) throw new Error('the view stack is empty');
  const word = readWord(read);
  return { pages: ((await word(top.view + PAGES_END)) - (await word(top.view + PAGES_BEGIN))) / 4, index: await word(top.view + PAGE_INDEX) };
}

/** The page state once the SRC page has drawn and the hook has acted (the vector holds its final length for the track's type). */
async function settledPages(rt: Rt, pages: number): Promise<{ pages: number; index: number }> {
  return pollUntil(rt.clock, () => pageState(rt.session), (s) => s.pages === pages, {
    withinMs: 3000,
    intervalMs: 50,
    message: `the SRC page view holds ${pages} page(s)`,
  });
}

describeOn('dt2', `DT2 ${FIRMWARE.dt2} the SRC page of a run-time machine has one page`, () => {
  const run = cardRig('dt2', 'src-page-dt2', {
    dsp: 'sharc',
    roots: RT,
    symbols: tableSymbols('dt2'),
    initial: (rig) => ({ modules: [ID], selection: [rig.mod(ID).name] }),
  });

  /** Choose each stock list position and check the two pages of the sample machines: the page key flips the page. */
  async function expectStockTwoPages(rt: Rt, when: string): Promise<void> {
    const seen: number[] = [];
    for (const position of STOCK_POSITIONS) {
      await pickSine(rt, position, 14);
      const type = await trackType(rt.session, 1);
      if (!STOCK_SAMPLE_TYPES.includes(type)) continue;
      seen.push(type);
      await rt.ui.tap('SRC', { until: { drained: true } });
      expect(await settledPages(rt, 2), `${when}: stock type ${type} has two pages`).toMatchObject({ index: 0 });
      await rt.ui.tap('SRC', { until: { drained: true } });
      expect((await pageState(rt.session)).index, `${when}: stock type ${type}: SRC again flips to the second page`).toBe(1);
    }
    expect(seen.sort(), `${when}: the sample machines were reached`).toEqual(STOCK_SAMPLE_TYPES);
  }

  test('an added machine has one SRC page, the stock sample machines keep two', async () => {
    const rt = await run.first();
    await expectStockTwoPages(rt, 'before');

    const type = await dynType(rt.session, run.plan, ID, 'sine');
    await pickSine(rt, 7, 14);
    expect(await trackType(rt.session, 1), 'track 1 holds the run-time machine').toBe(type);
    await rt.ui.tap('SRC', { until: { drained: true } });
    expect(await settledPages(rt, 1), 'one page, on page 0').toMatchObject({ index: 0 });
    for (const key of ['SRC', 'DOWN', 'UP']) {
      await rt.ui.tap(key, { until: { drained: true } });
      expect(await pageState(rt.session), `${key} does not flip the page of an added machine`).toEqual({ pages: 1, index: 0 });
    }

    await expectStockTwoPages(rt, 'after the added machine was on the track');
    await rt.session.expectNoFault('SRC pages');
  }, 900_000);
});
