import { Show, createResource, onCleanup } from 'solid-js';
import type { FsHost } from '@digi/workbench-core/host/host.ts';
import ComparisonAudio from './ComparisonAudio';

const wavLimit = 32 * 1024 * 1024;
const labels = ['A · Dry', 'B · Wet'] as const;

export default function FixtureAudio(props: { fs: Pick<FsHost, 'read'>; folder: string; passed: boolean }) {
  let disposed = false;
  const urls: string[] = [];
  onCleanup(() => {
    disposed = true;
    urls.forEach((url) => URL.revokeObjectURL(url));
  });

  async function load(name: string) {
    try {
      const bytes = await props.fs.read(props.folder, name, wavLimit + 1);
      if (disposed || bytes.byteLength < 44 || bytes.byteLength > wavLimit) return;
      const header = new DataView(bytes);
      if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645) return;
      const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      urls.push(url);
      return url;
    } catch {
      // A failed run can stop before producing either take.
      return undefined;
    }
  }

  const [media] = createResource(async () => Promise.all([load('dry.wav'), load('wet.wav')] as const));

  return (
    <Show when={media()} keyed>
      {(urls) => (
        <>
          <ComparisonAudio urls={urls} labels={labels} position={() => undefined} />
          <Show when={props.passed && urls.some((url) => !url)}>
            <p role="status">Some fixture audio could not be opened.</p>
          </Show>
        </>
      )}
    </Show>
  );
}
