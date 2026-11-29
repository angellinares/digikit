/** Messages for one offline DSP rig run. The invoke result supplies the saved report folder. */
export type RigSection = 'baseline' | 'moduleChecks' | 'listening';
export type RigStage = RigSection | 'preparing' | 'writing';

export interface RigCasePlan {
  id: string;
  name: string;
  device?: string;
  tap?: string;
  totalBlocks?: number;
  checkNames?: string[];
}

export interface RigCheckResult {
  kind: string;
  ok: boolean;
  message?: string;
  observed?: unknown;
  expected?: unknown;
}

export interface RigCaseResult {
  case: string;
  device: string | null;
  tap: string;
  status: 'pass' | 'fail' | 'skip' | 'error';
  message?: string;
  counts?: { blocks: number };
  checks: RigCheckResult[];
}

export type DspQualityProgress =
  | { type: 'stage'; stage: RigStage }
  | { type: 'caseList'; section: RigSection; cases: RigCasePlan[] }
  | { type: 'caseStarted'; id: string }
  | { type: 'blockProgress'; id: string; completed: number; total: number }
  | { type: 'checkFinished'; id: string; index: number; check: RigCheckResult }
  | { type: 'caseFinished'; id: string; result: RigCaseResult };
