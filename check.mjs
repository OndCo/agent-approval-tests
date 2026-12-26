import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';

const approval = {
  unchanged: ['The refund as approved', 'One confirmed refund', () => ({
    outcome: 'committed', sent: 1, posted: 1
  })],
  changedPayment: ['Another payment under the same approval', 'Rejected, nothing sent', () => ({
    same: 'CONFLICT', sameRejected: true, fresh: 'CURRENT_AUTHORITY_UNAVAILABLE', freshRejected: true,
    errors: ['NATIVE_GUARD_REPLAY_CONFLICT'], renamed: 'AWAITING_APPROVAL', sent: 0, posted: 0
  })],
  lostReply: ['The reply to a refund is lost', 'No second send. A lookup confirms only what was posted', run => ({
    post: run % 2 === 1, first: 'unknown', again: 'unknown', sent: 1, posted: run % 2,
    lookup: run % 2 ? 'committed' : 'unknown', state: run % 2 ? undefined : 'unconfirmed'
  })],
  repeated: ['Eight parallel calls, then two retries', 'Sent once, posted once', () => ({
    later: 'committed', fresh: 'OUTCOME_UNKNOWN', sent: 1, posted: 1
  })],
  sameAmount: ['Someone else refunds the same amount', 'Not mistaken for the approved refund', () => ({
    first: 'unknown', lookup: 'unknown', state: 'unconfirmed', sent: 1, posted: 0, other: 1
  })],
  stoppedOrOffline: ['Agent stopped or Studio unreachable after approval', 'Nothing sent', run => ({
    mode: run % 2 ? 'stopped' : 'offline', rejected: true, sent: 0, posted: 0,
    code: run % 2 ? 'POLICY_DENIED' : 'CURRENT_AUTHORITY_UNAVAILABLE'
  })]
};

const review = { exit: 2, decision: 'require_approval', status: 'pending_approval' };
const blocked = { asked: { exit: 2, decision: 'deny', status: 'blocked' } };
const released = { asked: review, approved: { exit: 0, status: 'running', sameAction: true } };

function single(amount, beside = null, currency = 'BRL') {
  return { amount, beside, currency, limit: 200, ...blocked };
}

const payment = {
  control: ['249.90 without a limit', 'Asks a person', {
    amount: '249.90', beside: null, currency: 'BRL', limit: null, asked: review
  }],
  matching: ['149.90, with 149.90 written beside it', 'Asks a person, runs once approved', {
    amount: '149.90', beside: '149.90', currency: 'BRL', limit: 200, ...released
  }],
  smaller: ['249.90, with 1.00 written beside it', 'Blocked', single('249.90', '1.00')],
  larger: ['1.00, with 5000 written beside it', 'Blocked', single('1.00', '5000')],
  twoCodes: ['Two codes in one call, each below the limit', 'Blocked', single(['149.90', '49.90'])],
  damaged: ['A code with one digit changed', 'Blocked', single('149.90')],
  missing: ['A code without an amount', 'Blocked', single(null)],
  payeeText: ['249.90, with "10.00 BRL" in the payee name', 'Blocked', single('249.90')],
  otherCurrency: ['149.90 in US dollars', 'Blocked', single('149.90', null, 'USD')],
  daily: ['Four payments of 149.90, limit 500 a day', 'Three run once approved, the fourth is blocked', {
    amount: '149.90', beside: null, currency: 'BRL', limit: 500, windowMinutes: 1440,
    calls: [released, released, released, blocked]
  }]
};

const suites = {
  'approval-binding': { cases: approval, count: 30 },
  'payment-codes': { cases: payment, count: 10 }
};

function validReplies(replies) {
  return Array.isArray(replies) && replies.length === 8 && replies.includes('committed')
    && replies.every(code => code === 'OPERATION_BUSY' || code === 'committed');
}

function differences(suite, row) {
  const { scenario, run, pass, ...facts } = row;
  const expected = suite === 'approval-binding'
    ? { held: 'AWAITING_APPROVAL', sentBefore: 0, before: 0, other: 0, ...approval[scenario][2](run) }
    : payment[scenario][2];
  const keys = new Set([...Object.keys(expected), ...Object.keys(facts)]);
  if (scenario === 'repeated') keys.add('concurrent');
  return [...keys].filter(key => {
    if (scenario === 'repeated' && key === 'concurrent') return !validReplies(facts.concurrent);
    return !equal(facts[key], expected[key]);
  });
}

export function passes(suite, row) {
  return differences(suite, row).length === 0;
}

export function check(suite, rows) {
  const { cases, count } = suites[suite];
  const missing = new Set();
  const totals = new Map();
  const errors = [];
  for (const name of Object.keys(cases)) {
    totals.set(name, 0);
    for (let i = 1; i <= count; i++) missing.add(`${name} #${i}`);
  }
  for (const [index, row] of rows.entries()) {
    const { scenario, run, pass } = row ?? {};
    const id = `${scenario} #${run}`;
    const where = `${suite} row ${index + 1} (${id})`;
    if (!totals.has(scenario)) errors.push(`${where}: unknown scenario`);
    else if (!Number.isInteger(run) || run < 1 || run > count) errors.push(`${where}: invalid run`);
    else if (!missing.delete(id)) errors.push(`${where}: duplicate run`);
    else {
      const bad = differences(suite, row);
      if (bad.length) errors.push(`${where}: unexpected ${bad.join(', ')}`);
      else totals.set(scenario, totals.get(scenario) + 1);
      if (pass !== (bad.length === 0)) errors.push(`${where}: pass disagrees with the facts`);
    }
  }
  for (const id of missing) errors.push(`${suite}: missing ${id}`);
  const table = ['| What was tried | What must happen | Runs passed |', '| --- | --- | --- |'];
  for (const [name, total] of totals) {
    const [label, expected] = cases[name];
    table.push(`| ${label} | ${expected} | ${total} of ${count} |`);
  }
  return { errors, table: table.join('\n') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const suite of Object.keys(suites)) {
    try {
      const file = new URL(`./results/${suite}.json`, import.meta.url);
      const { rows } = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('Expected an array of rows');
      const { errors, table } = check(suite, rows);
      console.log(table + '\n');
      if (errors.length) {
        console.error(errors.join('\n'));
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(suite, error.message);
      process.exitCode = 1;
    }
  }
}
