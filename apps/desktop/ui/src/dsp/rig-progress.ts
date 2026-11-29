import { createStore } from 'solid-js/store';
import type {
  DspQualityProgress,
  RigCasePlan,
  RigCaseResult,
  RigCheckResult,
  RigSection,
  RigStage,
} from '@digi/workbench-core/host/dsp-quality.ts';

export interface LiveRigCase {
  plan: RigCasePlan;
  started: boolean;
  blocks?: { completed: number; total: number };
  checks: Array<RigCheckResult | undefined>;
  result?: RigCaseResult;
}

interface RigProgressState {
  stage?: RigStage;
  sections: Record<RigSection, string[]>;
  cases: Record<string, LiveRigCase | undefined>;
}

export function createRigProgress(module: string) {
  const [state, setState] = createStore<RigProgressState>({
    sections: { baseline: [], moduleChecks: [], listening: [] },
    cases: {},
  });

  function receive(event: DspQualityProgress) {
    switch (event.type) {
      case 'stage':
        setState('stage', event.stage);
        return;
      case 'caseList': {
        const added: string[] = [];
        for (const plan of event.cases) {
          if (state.cases[plan.id]) continue;
          setState('cases', plan.id, { plan, started: false, checks: [] });
          added.push(plan.id);
        }
        if (added.length) setState('sections', event.section, (ids) => [...ids, ...added]);
        return;
      }
    }

    const entry = state.cases[event.id];
    if (!entry || entry.result) return;
    switch (event.type) {
      case 'caseStarted':
        setState('cases', event.id, 'started', true);
        break;
      case 'blockProgress':
        setState('cases', event.id, 'blocks', { completed: event.completed, total: event.total });
        break;
      case 'checkFinished':
        setState('cases', event.id, 'checks', event.index, event.check);
        break;
      case 'caseFinished':
        setState('cases', event.id, 'result', event.result);
        break;
    }
  }

  return { module, state, receive };
}

export type RigProgress = ReturnType<typeof createRigProgress>;
