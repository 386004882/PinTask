import type { ComponentProps } from 'react';
import { createPortal } from 'react-dom';

type Props = Pick<ComponentProps<'button'>, 'ref' | 'disabled' | 'onClick'> & {
  pane: 'dashboard' | 'settings';
  slot?: HTMLElement | null;
};

export function BackButton({ pane, slot, ...button }: Props) {
  const control = <button {...button} type="button" className="pane-back flat" data-pane-back={pane}
    data-settings-back={pane === 'settings' ? '' : undefined} aria-label="返回工作台" title="返回工作台">
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="m12 5-7 7 7 7M5 12h14" />
    </svg>
  </button>;
  return slot ? createPortal(control, slot) : control;
}
