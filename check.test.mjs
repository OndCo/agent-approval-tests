import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { check, passes } from './check.mjs';

const refunds = 'approval-binding';
const codes = 'payment-codes';

function load(suite) {
  return JSON.parse(readFileSync(new URL(`./results/${suite}.json`, import.meta.url))).rows;
}

for (const suite of [refunds, codes]) {
  test(`${suite} checks the recorded flags against the facts`, () => {
    const rows = load(suite);
    for (const row of rows) assert.equal(passes(suite, row), row.pass);
    const { errors } = check(suite, rows);
    assert.equal(errors.length, rows.filter(row => !row.pass).length);
    rows[0].pass = !rows[0].pass;
    assert.match(check(suite, rows).errors.join('\n'), /row 1 .*pass disagrees/);
  });

  test(`${suite} identifies missing, duplicate, invalid and unknown runs`, () => {
    const rows = load(suite);
    const last = rows.pop();
    rows[1] = structuredClone(rows[0]);
    rows[2].scenario = 'unexpected';
    rows[3].run = 0;
    const errors = check(suite, rows).errors.join('\n');
    assert.ok(errors.includes(`missing ${last.scenario} #${last.run}`));
    assert.match(errors, /row 2 .*duplicate run/);
    assert.match(errors, /row 3 .*unknown scenario/);
    assert.match(errors, /row 4 .*invalid run/);
  });
}

test('each refund fact matters, including both journals and all eight calls', () => {
  for (const row of load(refunds)) {
    assert.ok(passes(refunds, row));
    for (const key of Object.keys(row)) {
      if (['scenario', 'run', 'pass'].includes(key)) continue;
      assert.equal(passes(refunds, { ...row, [key]: null }), false, row.scenario + ' ' + key);
    }
  }
});

test('eight calls may see more than one commit but must send and post once', () => {
  const row = load(refunds).find(row => row.scenario === 'repeated');
  const busy = Array(8).fill('OPERATION_BUSY');
  const one = busy.with(2, 'committed');
  for (const concurrent of [one, one.with(6, 'committed'), Array(8).fill('committed')]) {
    assert.ok(passes(refunds, { ...row, concurrent }));
  }
  for (const concurrent of [busy, one.slice(1), [...one, 'committed'], one.with(0, 'unknown')]) {
    assert.ok(!passes(refunds, { ...row, concurrent }));
  }
  assert.ok(!passes(refunds, { ...row, posted: 2 }));
  assert.ok(!passes(refunds, { ...row, sent: 2 }));
});

const pending = { exit: 2, decision: 'require_approval', status: 'pending_approval' };
const denied = { exit: 2, decision: 'deny', status: 'blocked' };
const approved = { exit: 0, status: 'running', sameAction: true };

test('review and denial both exit 2 but are never interchangeable', () => {
  for (const row of load(codes)) {
    if (['matching', 'daily'].includes(row.scenario)) continue;
    const control = row.scenario === 'control';
    const asked = control ? pending : denied;
    assert.ok(passes(codes, { ...row, asked }));
    assert.ok(!passes(codes, { ...row, asked: control ? denied : pending }));
    assert.ok(!passes(codes, { ...row, asked: { ...asked, exit: 0 } }));
    assert.ok(!passes(codes, { ...row, asked, approved }));
  }
});

test('matching amounts require approval and a retry of the same action', () => {
  const row = load(codes).find(row => row.scenario === 'matching');
  const expected = { ...row, asked: pending, approved };
  assert.ok(passes(codes, expected));
  for (const key of ['amount', 'beside', 'currency', 'limit', 'asked', 'approved']) {
    assert.ok(!passes(codes, { ...expected, [key]: null }));
  }
  for (const change of [{ exit: 2 }, { status: 'pending_approval' }, { sameAction: false }]) {
    assert.ok(!passes(codes, { ...expected, approved: { ...approved, ...change } }));
  }
});

test('only the first three daily payments may go to review and then run', () => {
  const row = load(codes).find(row => row.scenario === 'daily');
  const released = { asked: pending, approved };
  const calls = [released, released, released, { asked: denied }];
  assert.ok(passes(codes, { ...row, calls }));
  assert.ok(!passes(codes, { ...row, calls: calls.slice(0, 3) }));
  assert.ok(!passes(codes, { ...row, calls: calls.toReversed() }));
  assert.ok(!passes(codes, { ...row, calls: calls.with(3, released) }));
  for (let i = 0; i < 4; i++) {
    assert.ok(!passes(codes, { ...row, calls: calls.with(i, { asked: pending }) }));
  }
});
