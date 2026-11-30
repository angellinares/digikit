// The DigiKit logo, inlined so its --mark-* tokens follow the theme (styles/themes/*.css). Sizing rules: .brand-mark in site.css.
import type { JSX } from 'solid-js';
import mark from './digikit-mark.svg?raw';

export default function DigikitMark(props: { size?: number }): JSX.Element {
  const size = () => `${props.size ?? 18}px`;
  return (
    <>
      {/* oxlint-disable-next-line solid/no-innerhtml -- trusted SVG bundled with the app, not user input */}
      <span class="brand-mark" aria-hidden="true" style={{ width: size(), height: size() }} innerHTML={mark} />
    </>
  );
}
