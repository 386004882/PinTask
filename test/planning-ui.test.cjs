'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { utcFromLocal, localDateTime, validCalendarDate, inputsFor, emptyPlan } = require('../ui/planning.ts');

test('planning inputs preserve original UTC sub-minute precision and reject invalid local fields', () => {
  const original = '2026-12-09T01:23:45.678Z';
  assert.equal(utcFromLocal(localDateTime(original), original), original);
  assert.equal(utcFromLocal('', original), null);
  for (const value of ['2026-02-30T10:00', '2026-01-01T24:00', '2026-01-01T10:60', '2026-1-1T01:01']) {
    assert.throws(() => utcFromLocal(value, null));
  }
  assert.equal(validCalendarDate('2024-02-29'), true);
  assert.equal(validCalendarDate('2025-02-29'), false);
  assert.equal(validCalendarDate('0000-01-01'), false);
  const planned = { ...emptyPlan(), dueAt: original, focusDate: '2026-12-08' };
  assert.equal(inputsFor(planned).focusDate, '2026-12-08', 'Unrelated editing cannot silently clear an older focus day');
});

test('planning local datetime conversion rejects DST gaps and preserves a saved fold instant', () => {
  const script = `
    const assert = require('node:assert/strict');
    const { utcFromLocal, localDateTime } = require('./ui/planning.ts');
    assert.throws(() => utcFromLocal('2026-03-08T02:30', null));
    const original = '2026-11-01T06:30:45.678Z';
    assert.equal(localDateTime(original), '2026-11-01T01:30');
    assert.equal(utcFromLocal('2026-11-01T01:30', original), original);
    assert.equal(utcFromLocal('2026-03-08T03:30', null), '2026-03-08T07:30:00.000Z');
  `;
  execFileSync(process.execPath, ['-e', script], { cwd: process.cwd(),
    env: { ...process.env, TZ: 'America/New_York' }, stdio: 'pipe' });
});
