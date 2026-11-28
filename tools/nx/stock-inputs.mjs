// Nx plugin: the device-specific inputs of the stock-firmware suite (tools/gate/stock). The suite is the oracle of the device that has
// a folder tests/regression/<short>; its files come from the device data (device-files.mjs), so the project file names no device.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deviceShorts, filesOf } from './device-files.mjs';

export const createNodesV2 = [
  'tools/gate/stock/project.json',
  (files, _opts, ctx) =>
    files.map((f) => {
      const short = deviceShorts(ctx.workspaceRoot).find((s) =>
        existsSync(join(ctx.workspaceRoot, 'tests/regression', s)),
      );
      if (!short) throw new Error('stock-inputs: no device has a stock suite folder tests/regression/<short>');
      return [
        f,
        {
          projects: {
            'tools/gate/stock': {
              namedInputs: {
                stockDevice: [
                  ...filesOf(short, ctx.workspaceRoot).map((glob) => `{workspaceRoot}/${glob}`),
                  { dependentTasksOutputFiles: `dist/bytes/daemon-test-${short}.key`, transitive: false },
                ],
              },
            },
          },
        },
      ];
    }),
];
