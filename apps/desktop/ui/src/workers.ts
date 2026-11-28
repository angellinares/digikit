import type { WorkerFactory, WorkerPort } from '@digi/workbench-core/workers.ts';

export function createAnalyzerWorkers(): WorkerFactory<'analyzer'> {
  return {
    create: () =>
      new Worker(new URL('./analyzer/analyzer-worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WorkerPort,
  };
}

/** The compile worker of the module build (the desktop's only `new Worker` besides the analyzer's). */
export function createCompileWorkers(): WorkerFactory<'compile'> {
  return {
    create: () =>
      new Worker(new URL('../../../../packages/workbench-core/src/compile-worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as WorkerPort,
  };
}
