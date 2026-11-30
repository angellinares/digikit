import { createAnalyzerWorkers } from './workers';
import { createAppearance } from './appearance';
import { render } from 'solid-js/web';
import '@fontsource-variable/archivo/wdth.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@digi/workbench-core/ui/styles/site.css';
import '@digi/workbench-core/ui/styles/themes/slate.css';
import '@digi/workbench-core/ui/styles/palettes/amber.css';
import '@digi/workbench-core/ui/styles/palettes/violet.css';
import '@digi/workbench-core/ui/styles/palettes/soft-amber.css';
import '@digi/workbench-core/ui/styles/palettes/soft-coral.css';
import '@digi/workbench-core/ui/styles/palettes/soft-clay.css';
import '@digi/workbench-core/ui/styles/palettes/soft-rose.css';
import '@digi/workbench-core/ui/styles/palettes/soft-lilac.css';
import '@digi/workbench-core/ui/styles/palettes/soft-lavender.css';
import '@digi/workbench-core/ui/styles/palettes/soft-sky.css';
import '@digi/workbench-core/ui/styles/palettes/soft-sea.css';
import '@digi/workbench-core/ui/styles/palettes/soft-sage.css';
import '@digi/workbench-core/ui/styles/palettes/soft-steel.css';
import '@digi/workbench-core/ui/styles/palettes/fog.css';
import '@digi/workbench-core/ui/styles/palettes/sage.css';
import '@digi/workbench-core/ui/styles/palettes/lavender.css';
import '@digi/workbench-core/ui/styles/palettes/peach.css';
import '@digi/workbench-core/ui/styles/palettes/tide.css';
import '@digi/workbench-core/ui/styles/palettes/graphite.css';
import '@digi/workbench-core/ui/styles/palettes/phosphor.css';
import '@digi/workbench-core/ui/styles/palettes/solder.css';
import '@digi/workbench-core/ui/styles/palettes/copper.css';
import '@digi/workbench-core/ui/styles/palettes/signal.css';
import '@digi/workbench-core/ui/styles/palettes/oled.css';
import '@digi/workbench-core/ui/styles/palettes/midnight.css';
import '@digi/workbench-core/ui/styles/palettes/mint.css';
import '@digi/workbench-core/ui/styles/palettes/rose.css';
import '@digi/workbench-core/ui/styles/palettes/sand.css';
import '@digi/workbench-core/ui/styles/palettes/lime.css';
import '@digi/workbench-core/ui/styles/palettes/tangerine.css';
import './console.css';
import './native.css';
import './tooltip.css';
import WorkbenchShell, { type WorkbenchShellOptions } from './WorkbenchShell';
import type { DesktopApps } from './desktop-app';
import type { Host } from '@digi/workbench-core/host/host.ts';
import { installNativeFeel } from './native';
import { installTooltips } from './tooltip';
import AppProvider from '@digi/workbench-core/ui/transfer/AppProvider.tsx';

export function mountWorkbench(host: Host, apps: DesktopApps, options: WorkbenchShellOptions = {}) {
  const analyzerWorkers = createAnalyzerWorkers();
  const appearance = createAppearance(apps.app.storage, document.documentElement);
  installNativeFeel();
  installTooltips();

  render(
    () => (
      <AppProvider app={apps.app} firmware={apps.firmware}>
        <WorkbenchShell
          {...options}
          appearance={appearance}
          host={host}
          analyzerWorkers={analyzerWorkers}
          tools={apps}
        />
      </AppProvider>
    ),
    document.getElementById('app')!,
  );
}
