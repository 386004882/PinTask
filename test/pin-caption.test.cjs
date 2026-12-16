'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { pinCaption, pinCaptionLayout } = require('../dist/pin-caption');
const { placePinDock } = require('../dist/pin-dock-geometry');

test('AC-32 counts graphemes, including mixed CJK, joined emoji, combining marks, flags and modifiers', () => {
  const clusters = ['行', '👩‍👩‍👧‍👦', 'e\u0301', '🇨🇳', '👍🏽', '動'];
  const title = clusters.join('');
  assert.equal(pinCaption(title, 5).text, `${clusters.slice(0, 5).join('')}...`);
  assert.equal(pinCaption(title, 6).text, title);
  assert.equal(pinCaption(title, 64).text, title);
  assert.equal(pinCaption('行'.repeat(25)).text, `${'行'.repeat(24)}...`);
  assert.equal(pinCaption('行'.repeat(24)).text, '行'.repeat(24));
  assert.equal(pinCaption('').text, '');
});

test('AC-32 native caption wing shifts at work-area edges without moving or scaling its image shell', () => {
  const area = { x: -1100, y: 48, width: 1100, height: 900 };
  for (const x of [area.x, -580, -52]) {
    const base = { x, y: 70, width: 52, height: 74 };
    const { bounds, caption, imageShell } = pinCaptionLayout(base, area, 820);
    assert.ok(bounds.x >= area.x && bounds.x + bounds.width <= 0);
    assert.equal(bounds.x + imageShell.left, x);
    assert.equal(bounds.width - imageShell.left - imageShell.right, 52);
    assert.equal(caption.width, 820);
    assert.ok(caption.left >= 0 && caption.left + caption.width <= bounds.width);
  }
  assert.equal(pinCaptionLayout({ x: -52, y: 200, width: 52, height: 74 }, area, 6000).caption.width, 1100);
});

test('AC-32 all four collapsed widths fit a long caption, without sacrificing seam or taskbar guards', () => {
  const workArea = { x: -1000, y: -10, width: 1000, height: 800 };
  const display = { id: 1, bounds: workArea, workArea };
  const pin = { x: -55, y: 620, width: 52, height: 74 };
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    const dock = placePinDock(display, [display], pin, edge, true, [], 780);
    assert.equal(dock.strip.width, 780);
    assert.equal(dock.strip.height, 22);
    assert.equal(dock.expanded.width, 52);
    assert.ok(dock.strip.x >= workArea.x && dock.strip.x + dock.strip.width <= 0);
    assert.ok(dock.footprint.x >= workArea.x && dock.footprint.x + dock.footprint.width <= 0);
  }
  const neighbor = { id: 2, bounds: { x: 0, y: -10, width: 600, height: 800 } };
  assert.equal(placePinDock(display, [display, neighbor], pin, 'right', true, [], 780), null);
  const taskbar = { ...display, bounds: { ...workArea, height: workArea.height + 40 } };
  assert.equal(placePinDock(taskbar, [taskbar], pin, 'bottom', true, [], 780), null);
});
