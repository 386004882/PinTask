'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { recoverBounds, imageBounds, actualZoom, zoomBounds, constrainedZoom, pinToolbarHeight, displayedImageBounds,
  thumbnailViewport, pinImagePoint, pinShadowInset, pinResizeGrip, thumbnailResizeGrip,
  resizeThumbnailViewport } = require('../dist/pin-geometry');

const primary = { x: 0, y: 0, width: 1920, height: 1040 };
const left = { x: -1280, y: -200, width: 1280, height: 984 };

test('pin on a negative-coordinate display stays on that display in DIP', () => {
  const bounds = { x: -1200, y: -100, width: 600, height: 400 };
  assert.deepEqual(recoverBounds(bounds, [primary, left]), bounds);
});

test('removed external display recovers the complete pin into primary work area', () => {
  const recovered = recoverBounds({ x: -1200, y: -100, width: 600, height: 400 }, [primary]);
  assert.deepEqual(recovered, { x: 0, y: 0, width: 600, height: 400 });
});

test('DPI/work-area shrink constrains oversized bounds including toolbar', () => {
  const small = { x: 50, y: 60, width: 800, height: 560 };
  assert.deepEqual(recoverBounds({ x: 700, y: 900, width: 1600, height: 1000 }, [small]), small);
});

test('a pin straddling screens chooses greatest visible intersection, not primary', () => {
  const bounds = { x: -500, y: 0, width: 600, height: 400 };
  assert.equal(recoverBounds(bounds, [primary, left]).x, -600);
});

test('image fit and cascaded position remain fully visible for portrait and landscape samples', () => {
  for (const [width, height] of [[1600, 900], [900, 1600]]) {
    const bounds = imageBounds(width, height, 2, primary, 180);
    assert.deepEqual(recoverBounds(bounds, [primary]), bounds);
    assert.ok(bounds.width >= 200);
    assert.ok(bounds.height >= 140);
  }
});

test('missing displays and invalid image dimensions fail explicitly', () => {
  assert.throws(() => recoverBounds(primary, []), /No display/);
  for (const size of [0, -1, NaN, Infinity]) {
    assert.throws(() => imageBounds(size, 500, 1, primary), /Invalid pin/);
  }
});

test('zoom is cursor-anchored and geometrically reversible away from clamps', () => {
  for (const toolbar of [0, pinToolbarHeight('compact')]) {
    const old = { x: 400, y: 380, width: 800, height: 480 + toolbar };
    const anchor = { x: 600, y: 500 + toolbar };
    const enlarged = zoomBounds(old, 800, 480, 1.1, primary, toolbar, anchor);
    assert.deepEqual(enlarged, { x: 380, y: 368, width: 880, height: 528 + toolbar });
    assert.deepEqual(zoomBounds(enlarged, 800, 480, 1.1 / 1.1, primary, toolbar, anchor), old);
    assert.equal(actualZoom(enlarged, 800, 480, toolbar), 1.1);
  }
});

test('scale limits defer to minimum window size and work area', () => {
  assert.equal(constrainedZoom(500, 300, 10, primary, 0), 1040 / 300);
  assert.equal(constrainedZoom(800, 480, 0.01, primary, 32), 108 / 480);
  assert.equal(constrainedZoom(300, 200, 8, primary, 0), 4);
  for (const [width, height] of [[2500, 1000], [1000, 2500], [32, 800]]) {
    const old = imageBounds(width, height, 0.5, left, 0, 32);
    const next = zoomBounds(old, width, height, 99, left, 32, { x: old.x + 1, y: old.y + 32 });
    assert.deepEqual(recoverBounds(next, [left]), next);
    assert.ok(next.width >= Math.min(width, 200) && next.height >= 140);
  }
});

test('thumbnail sizing clamps image and screen independently without adding scale', () => {
  const inset = pinShadowInset;
  const area = { ...left, width: 150, height: 134 };
  const view = thumbnailViewport(800, 303, .45, 280, 200, area, 22, inset, { x: 0, y: 1 });
  assert.equal(view.width, 150);
  assert.equal(view.height, 134);
  assert.equal(view.crop.x, 0);
  assert.equal(view.crop.y, 1 - view.crop.height);
  assert.equal(view.crop.width * 800 * .45, 130);
  assert.ok(Math.abs(view.crop.height * 303 * .45 - 92) < 1e-10);
  const tiny = thumbnailViewport(31, 19, .45, 280, 200, primary, 0, inset);
  assert.deepEqual(tiny.crop, { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(tiny.width, 34);
  assert.equal(tiny.height, 29);
  assert.equal(displayedImageBounds({ ...primary, ...tiny }, 31, 19, 0, 0, inset, .45).width, 31 * .45);
});

test('inset-aware zoom retains its pixel anchor and never turns transparent padding into a crop anchor', () => {
  const old = { x: 400, y: 380, width: 820, height: 524 };
  const inset = pinShadowInset, toolbar = 0, caption = 24;
  const point = { x: 610, y: 510 };
  const rect = displayedImageBounds(old, 800, 480, toolbar, caption, inset);
  assert.deepEqual(pinImagePoint(rect, point), { x: .25, y: .25 });
  assert.equal(pinImagePoint(rect, { x: old.x + 2, y: point.y }), undefined);
  const next = zoomBounds(old, 800, 480, 1.1, primary, toolbar, point, caption, inset);
  const scaledPoint = pinImagePoint(displayedImageBounds(next, 800, 480, toolbar, caption, inset), point);
  assert.ok(Math.abs(scaledPoint.x - .25) < 1e-10 && Math.abs(scaledPoint.y - .25) < 1e-10);
});

test('full and thumbnail grips cover all eight image zones at their respective 6 and 12 DIP limits', () => {
  const image = { x: -40.5, y: 30.5, width: 100, height: 80 };
  for (const [hit, band] of [[pinResizeGrip, 6], [thumbnailResizeGrip, 12]]) {
    const offset = (axis, sign) => sign < 0 ? band - .5 : sign > 0 ? axis - band : axis / 2;
    for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) {
      const point = { x: image.x + offset(image.width, x), y: image.y + offset(image.height, y) };
      assert.deepEqual(hit(image, point), x || y ? { x, y } : null);
    }
    for (const [dx, dy] of [[band, 40], [100 - band - .5, 40], [50, band], [50, 80 - band - .5],
      [-.5, .5], [100, .5], [.5, -.5], [.5, 80]]) {
      assert.equal(hit(image, { x: image.x + dx, y: image.y + dy }), null);
    }
  }
});

test('both grip bands are capped at one quarter of each image axis', () => {
  const tiny = { x: 2, y: 4, width: 16, height: 8 };
  for (const hit of [pinResizeGrip, thumbnailResizeGrip]) {
    assert.deepEqual(hit(tiny, { x: 5, y: 5 }), { x: -1, y: -1 });
    assert.deepEqual(hit(tiny, { x: 14, y: 11 }), { x: 1, y: 1 });
    assert.deepEqual(hit(tiny, { x: 9, y: 5 }), { x: 0, y: -1 });
    assert.deepEqual(hit(tiny, { x: 3, y: 7 }), { x: -1, y: 0 });
    assert.equal(hit(tiny, { x: 6, y: 6 }), null);
  }
});

test('each thumbnail corner resizes the two axes independently and holds both opposite anchors', () => {
  const crop = { x: .25, y: .25, width: .25, height: .25 };
  const image = { x: -860, y: 40, width: 200, height: 160 };
  const source = { width: 800, height: 640 };
  const toolbar = 32, caption = 22, inset = 10;
  for (const x of [-1, 1]) for (const y of [-1, 1]) {
    const result = resizeThumbnailViewport(image, crop, source, { x: x * 40, y: -y * 32 }, { x, y },
      left, toolbar, caption, inset);
    assert.deepEqual(result.size, { width: 240, height: 128 });
    assert.equal(result.bounds.width, 240 + 2 * inset);
    assert.equal(result.bounds.height, 128 + 2 * inset + toolbar + caption);
    const screenAnchor = (before, size, offset, after, span, sign) => {
      assert.equal(after + offset + (sign < 0 ? span : 0), before + (sign < 0 ? size : 0));
    };
    screenAnchor(image.x, image.width, inset, result.bounds.x, result.size.width, x);
    screenAnchor(image.y, image.height, toolbar + inset, result.bounds.y, result.size.height, y);
    assert.equal(x < 0 ? result.crop.x + result.crop.width : result.crop.x, x < 0 ? .5 : .25);
    assert.equal(y < 0 ? result.crop.y + result.crop.height : result.crop.y, y < 0 ? .5 : .25);
  }
});

test('thumbnail resize clamps to work area, opposite source anchor, and a reachable minimum', () => {
  const area = { x: 0, y: 0, width: 320, height: 280 };
  const image = { x: 180, y: 72, width: 100, height: 100 };
  const crop = { x: .25, y: .6, width: .2, height: .25 };
  const source = { width: 500, height: 400 };
  const inset = 10, caption = 22;
  const resize = (dx, dy) => resizeThumbnailViewport(image, crop, source, { x: dx, y: dy },
    { x: 1, y: 1 }, area, 0, caption, inset);
  const maximum = resize(9999, 9999);
  assert.deepEqual(maximum.size, { width: 130, height: 160 });
  assert.deepEqual(maximum.bounds, { x: 170, y: 62, width: 150, height: 202 });
  assert.deepEqual(maximum.crop, { ...crop, width: .26, height: .4 });
  const minimum = resize(-9999, -9999);
  assert.deepEqual(minimum.size, { width: 32, height: 32 });
  assert.deepEqual(minimum.crop, { ...crop, width: .064, height: .08 });
  const tiny = { x: 50.25, y: 40.125, width: 9.5, height: 7.75 };
  const full = { x: 0, y: 0, width: 1, height: 1 };
  const unchanged = resizeThumbnailViewport(tiny, full, tiny, { x: -50, y: 50 },
    { x: 1, y: -1 }, area, 0, 0, inset);
  assert.deepEqual(unchanged.crop, full);
  assert.deepEqual(unchanged.size, { width: tiny.width, height: tiny.height });
  assert.equal(unchanged.bounds.width, 30);
  assert.equal(unchanged.bounds.height, 28);
});

test('a fractional source edge stays unscaled when resizing only the other thumbnail axis', () => {
  const image = { x: -1099.75, y: 0, width: 60.5, height: 100 };
  const crop = { x: 0, y: .2, width: 1, height: .5 };
  const result = resizeThumbnailViewport(image, crop, { width: 60.5, height: 200 }, { x: -300, y: -120 },
    { x: 0, y: -1 }, left, 0, 0, 0);
  assert.deepEqual(result.crop, { x: 0, y: 0, width: 1, height: .7 });
  assert.deepEqual(result.size, { width: 60.5, height: 140 });
  assert.deepEqual(result.bounds, { x: -1100, y: -40, width: 61, height: 140 });
});
