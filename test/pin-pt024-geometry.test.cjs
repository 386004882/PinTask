'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { containsPoint, initialPinCrop, selectPinCrop, panPinCrop, displayedImageBounds,
  pinResizeGrip, resizePinBounds, zoomBounds } = require('../dist/pin-geometry');
const { dockAfterDrag, placePinDock } = require('../dist/pin-dock-geometry');

const primary = { id: 1, bounds: { x: 0, y: 0, width: 1200, height: 940 },
  workArea: { x: 0, y: 0, width: 1200, height: 900 } };
const west = { id: 2, bounds: { x: -700, y: 200, width: 700, height: 460 },
  workArea: { x: -700, y: 200, width: 700, height: 420 } };

test('crop edits compose in the displayed region, not in the original image coordinate space', () => {
  const crop = initialPinCrop(1120, 800);
  assert.deepEqual(crop, { x: .375, y: .375, width: .25, height: .25 });
  const selected = selectPinCrop(crop, { x: .5, y: .25, width: .5, height: .5 }, 1120, 800);
  assert.deepEqual(selected, { x: .5, y: .4375, width: .125, height: .125 });
  assert.deepEqual(panPinCrop(selected, .5, -.5), { ...selected, x: .4375, y: .5 });
  assert.deepEqual(panPinCrop(selected, 100, -100), { ...selected, x: 0, y: .875 });
  assert.equal(selectPinCrop(crop, { x: 0, y: 0, width: .001, height: .01 }, 1120, 800), null);
  assert.equal(selectPinCrop(crop, { x: NaN, y: 0, width: 1, height: 1 }, 1120, 800), null);
  assert.deepEqual(initialPinCrop(60, 80), { x: 0, y: 0, width: 1, height: 1 });
});

test('the frame fits between a top toolbar and a bottom caption, keeping wheel zoom cursor anchored', () => {
  const old = { x: 300, y: 220, width: 240, height: 164 };
  const image = displayedImageBounds(old, 200, 100, 32, 22);
  assert.ok(Math.abs(image.x - 310) < 1e-9);
  assert.ok(Math.abs(image.y - 252) < 1e-9);
  assert.ok(Math.abs(image.height - 110) < 1e-9);
  const anchor = { x: 420, y: 307 };
  const next = zoomBounds(old, 200, 100, 1.65, primary.workArea, 32, anchor, 22);
  const scaled = displayedImageBounds(next, 200, 100, 32, 22);
  assert.equal(scaled.x + scaled.width / 2, anchor.x);
  assert.ok(Math.abs(scaled.y + scaled.height / 2 - anchor.y) <= .5);
});

test('Windows resize grips use the fitted image, not the letters or transparent window padding', () => {
  const minimum = { x: 100, y: 100, width: 200, height: 140 };
  for (const [width, height] of [[180, 15], [15, 180]]) {
    const image = displayedImageBounds(minimum, width, height, 0, 22);
    assert.equal(pinResizeGrip(image, { x: image.x + 1, y: image.y + 1 }).x, -1);
    assert.deepEqual(pinResizeGrip(image, { x: image.x + image.width - 1, y: image.y + image.height - 1 }),
      { x: 1, y: 1 });
    assert.equal(pinResizeGrip(image, { x: image.x - 1, y: image.y }), null);
    assert.equal(pinResizeGrip(image, { x: image.x, y: image.y + image.height + 1 }), null);
    assert.equal(pinResizeGrip(image, { x: image.x + image.width / 2, y: image.y + image.height / 2 }), null);
  }
  const old = { x: 400, y: 250, width: 400, height: 222 };
  assert.deepEqual(resizePinBounds(old, 400, 200, { x: -80, y: 19 }, { x: -1, y: 0 }, primary.workArea, 22),
    { x: 320, y: 230, width: 480, height: 262 });
  assert.deepEqual(resizePinBounds(old, 400, 200, { x: 3000, y: 0 }, { x: -1, y: 0 }, primary.workArea, 22),
    { x: 600, y: 291, width: 200, height: 140 });
  const maximum = resizePinBounds(old, 400, 200, { x: 3000, y: 3000 }, { x: 1, y: 1 }, primary.workArea, 22);
  assert.deepEqual(maximum, { x: 0, y: 250, width: 1200, height: 622 });
});

test('only eligible nearby edges dock; negative-DIP coordinates and partial monitor seams work', () => {
  const dropped = { x: 6, y: 300, width: 300, height: 280 };
  assert.equal(dockAfterDrag(primary, [primary, west], dropped, dropped, { x: 96, y: 330 }, true, []), null);
  const northOfSeam = { ...dropped, y: 0, height: 150 };
  const top = dockAfterDrag(primary, [primary, west], northOfSeam, northOfSeam, { x: 96, y: 36 }, true, []);
  assert.equal(top.edge, 'top');
  assert.equal(top.strip.height, 22);
  const bottom = { ...dropped, x: 400, y: 620 };
  assert.equal(dockAfterDrag(primary, [primary, west], bottom, bottom, { x: 450, y: 750 }, false, []), null);
  const outside = { ...dropped, x: -697 };
  const left = dockAfterDrag(west, [west, primary], outside, outside, { x: -600, y: 330 }, false, []);
  assert.equal(left.edge, 'left');
  assert.equal(left.strip.x, -700);
  assert.equal(left.strip.width, 8);
  const deepInside = { ...dropped, x: 40 };
  assert.equal(dockAfterDrag(primary, [primary], deepInside, deepInside, { x: 96, y: 330 }, true, []), null);
});

test('reserved strips are kept accessible while other pins are collapsed or expanded', () => {
  const first = { x: 900, y: 200, width: 300, height: 300 };
  const a = placePinDock(primary, [primary], first, 'right', true, []);
  const b = placePinDock(primary, [primary], first, 'right', false, [a]);
  const intersects = (left, right) => left.y < right.y + right.height && left.y + left.height > right.y;
  assert.ok(a && b);
  assert.ok(!intersects(a.strip, b.expanded));
  assert.ok(!intersects(a.expanded, b.strip));
  assert.equal(placePinDock(primary, [primary], { ...first, height: 880 }, 'right', false, [a]), null);
});

test('left and right title tabs are horizontal, within the expanded rect, and avoid other previews when possible', () => {
  for (const edge of ['left', 'right']) {
    const narrow = { x: 0, y: 168, width: 200, height: 520 };
    const taller = { ...primary, bounds: { ...primary.bounds, height: 1440 },
      workArea: { ...primary.workArea, height: 1400 } };
    const a = placePinDock(taller, [taller], narrow, edge, true, []);
    assert.equal(a.strip.width, 150);
    assert.equal(a.strip.height, 22);
    assert.equal(a.strip.x, edge === 'left' ? 0 : 1050);
    assert.ok(containsPoint(a.expanded, a.strip));
    assert.ok(containsPoint(a.expanded, { x: a.strip.x + a.strip.width - 1, y: a.strip.y + a.strip.height - 1 }));
    const b = placePinDock(taller, [taller], { ...narrow, y: 310 }, edge, true, [a]);
    assert.ok(b.expanded.y >= a.expanded.y + a.expanded.height, 'prefer disjoint expanded previews');
    const small = placePinDock(taller, [taller], { ...narrow, width: 90 }, edge, true, []);
    assert.equal(small.strip.width, 90);
    assert.equal(small.strip.height, 22);
  }
});
