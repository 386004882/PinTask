import type { Bounds } from './pin-geometry';
import { pinTitleLength } from './pin-preferences';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const pinTitleHeight = 22;
const captionPadding = 12;

export function pinCaption(title: string, limit: number = pinTitleLength.default) {
  let count = 0;
  for (const { index } of graphemes.segment(title)) {
    if (count === limit) return { text: `${title.slice(0, index)}...`, estimate: count * 14 + 18 };
    count++;
  }
  return { text: title, estimate: count ? count * 14 + captionPadding : 0 };
}

export function captionMeasureScript(text: string): string {
  // Measure with the same font fallback and shaping as the visible label, including RTL and emoji.
  return `(() => {
    const sample = document.createElement('span');
    sample.className = 'pin-caption-sample';
    sample.dir = 'auto';
    sample.textContent = ${JSON.stringify(text)};
    document.body.append(sample);
    try { return Math.ceil(sample.getBoundingClientRect().width) + ${captionPadding}; }
    finally { sample.remove(); }
  })()`;
}

export function pinCaptionLayout(base: Bounds, area: Bounds, desiredWidth: number) {
  const width = Math.min(desiredWidth, area.width);
  const x = width ? Math.max(area.x, Math.min(Math.floor(base.x + (base.width - width) / 2),
    area.x + area.width - width)) : base.x;
  const nativeX = Math.min(base.x, x);
  const right = Math.max(base.x + base.width, x + width);
  return {
    bounds: { ...base, x: nativeX, width: right - nativeX },
    imageShell: { left: base.x - nativeX, right: right - base.x - base.width },
    caption: { left: x - nativeX, width },
  };
}
