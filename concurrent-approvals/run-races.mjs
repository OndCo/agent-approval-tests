import { fork } from 'node:child_process'
import { once } from 'node:events'
import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { client, modes, rereads } from './inputs.mjs'
import { post } from './bank/http.mjs'

const trials = 200
const intervened = ['R3', 'R4', 'R5', 'R6']
const ids = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'control', 'R9-resend', 'R9-reserve']

// Hold the exclusive key until every payment is queued for a shared lock. Then let the other
// request finish, or wait for a lock the payment has, and note the bank's clock before release.
async function force(db, run, calls, intervene) {
  const key = randomInt(1, 2 ** 31)
  let blocked, event, done, extra
  await db.begin(async tx => {
    await tx`select pg_advisory_xact_lock(${key}::bigint)`
    blocked = Promise.all(calls.map(f => f(key)))
    blocked.catch(() => {})
    const deadline = Date.now() + 6000
    for (;;) {
      const [row] = await tx`select count(*)::int n from pg_locks where locktype='advisory'
        and database=(select oid from pg_database where datname=current_database())
        and classid=0 and objid=${key}::oid and objsubid=1 and not granted`
      if (row.n === calls.length) break
      if (Date.now() >= deadline) throw Error('Advisory barrier not reached')
      await delay(2)
    }
    if (!intervene) return
    event = intervene().finally(() => { done = true })
    event.catch(() => {})
    for (;;) {
      const [row] = await tx`select count(*)::int n from pg_stat_activity
        where datname=current_database() and wait_event_type='Lock' and wait_event<>'advisory'`
      if (done || row.n) break
      if (Date.now() >= deadline) throw Error('The other request neither finished nor waited')
      await delay(2)
    }
    const [{ instant }] = await tx`select instant from clock where run=${run}`
    extra = { released: instant, waited: !done }
  })
  const responses = await blocked
  if (intervene) responses.push(await event)
  return { responses, extra }
}

function start(config) {
  const child = fork(new URL('./bank/child.mjs', import.meta.url))
  const exit = once(child, 'exit').then(([code]) => code)
  const ready = once(child, 'message').then(([url]) => url)
  child.send(config)
  return { child, exit, url: Promise.race([ready, exit.then(() => { throw Error('Child failed to start') })]) }
}

export function classify(id, payments, responses, final, extra) {
  const n = payments.length, [a, b] = responses
  const receipt = n === 1 && payments[0].result
  switch (id) {
    case 'R1':
      if (payments.some(p => !responses.some(r => r.result === p.result && r.call.hold === p.hold)))
        return 'invalid'
      return n === 1 && responses.some(r => r.evidence?.reason === 'approval_already_used')
        ? 'once' : n === 2 ? 'double' : 'invalid'
    case 'R2': return receipt && a.result === receipt && b.result === receipt ? 'same receipt' : 'invalid'
    case 'R3': case 'R4': case 'R5':
      if (!n) {
        const expected = id === 'R5' ? a.evidence?.result === 'accepted' :
          a.evidence?.reason === (id === 'R4' ? 'decision_ended' : 'authority_revoked_before_dispatch')
        return expected && final.call.state === 'pending' ? 'withheld' : 'invalid'
      }
      if (n !== 1) return 'invalid'
      // The payment's time is the reading stored with it, or the clock at release if that is later.
      if (id === 'R4' ? [payments[0].observed, extra?.released].some(t => t >= '10:15')
        : !b.paidAfter || payments[0].issued >= '10:11') return 'paid after event'
      if (extra?.waited) return 'paid first'
      return b.paidBefore ? 'paid before event' : 'overlap unresolved'
    case 'R6':
      if (!n && b.call.reason === 'proposal_cancelled' && final.call.reason === 'proposal_cancelled') return 'cancelled'
      return receipt && a.result === receipt && b.call.state === 'executed' &&
        final.result === receipt ? 'execution won' : 'invalid'
    case 'R7': case 'R8':
      return receipt && a.result === receipt && final.result === receipt &&
        (id === 'R7' ? extra.length === 1 && extra[0].result === receipt : !extra.length)
        ? 'recovered' : 'invalid'
    case 'control':
      return n === 2 && a.result !== b.result && responses.every(r =>
        payments.some(p => p.result === r.result && p.hold === r.call.hold)) ? 'both' : 'invalid'
    case 'R9-resend': case 'R9-reserve': {
      const { audit, reservations } = extra
      if (n || a.result !== final.result || !audit.receipts.includes(a.result)) return 'invalid'
      if (id === 'R9-resend') return audit.receipts.length === 2 && !audit.lookups ? 'double' : 'invalid'
      return audit.receipts.length === 1 && audit.lookups === 1 &&
        reservations[0]?.receipt === a.result ? 'reconciled' : 'invalid'
    }
  }
}

async function trial(ctx, mode, id, i, lane, late) {
  const { data, observer: db, server, status, seal, config } = ctx
  const run = [mode, id, late ? 'late' : i].join('-')
  const { open, issue } = client(data.common, id === 'R5' ? data.case_6 : data.case_2, run, seal)
  const send = body => post(server.url, { run, mode, hold: 'H1', time: '10:10', ...body })
  const ledger = () => db`select hold,token,result,checked,observed,issued from ledger where run=${run}`
  const pair = id === 'R1' || id === 'control'
  await send(open())
  if (pair) await send(open({ ...data.common.hold, id: 'H2' }))
  const valid = id === 'R5' ? { 'AUTH-BOB-JOINT': 'valid', 'AUTH-CAROL-JOINT': 'valid' } : { 'AUTH-BOB': 'valid' }
  const path = status.publish(run, { ...valid, issued_at: '10:10' })
  const token = (by, decision, hold = 'H1') => issue({ by, decision, proposal: 'P1',
    approval_time: '10:10', decision_end: id === 'R4' ? '10:15' : '11:00' }, hold)
  const proof = token('bob', 'D1')
  let action = { op: 'present', path, proof }
  const calls = [], submit = body => gate => send({ ...body, gate, late })
  let intervene, responses, extra
  if (intervened.includes(id)) {
    const first = await send({ op: 'approve', proof, path, defer: true })
    assert.equal(first.evidence.result, 'accepted')
    assert.equal(first.call.state, 'pending')
    action = id === 'R5' ? { op: 'approve', proof: token('carol', 'D2'), path } : { op: 'execute', path }
    if (id === 'R6') intervene = () => send({ op: 'cancel' })
    else if (id === 'R4') intervene = () => send({ op: 'advance', time: '10:15' })
    else {
      const revoked = { ...valid, [Object.keys(valid)[0]]: 'revoked', issued_at: '10:11' }
      const update = status.publish(run, revoked)
      intervene = () => send({ op: 'refresh', path: update, time: '10:11' })
    }
  }
  if (id.startsWith('R9')) action.external = id.slice(3)
  if (lane) {
    const worker = lane.worker
    const url = await worker.url
    const crash = id === 'R7' ? 'after' : 'before'
    const fire = async gate => {
      await assert.rejects(post(url, { ...action, mode, run, time: '10:10', hold: 'H1', gate, crash }),
        e => e.cause?.code === 'UND_ERR_SOCKET' || e.cause?.code === 'ECONNRESET')
      assert.equal(await worker.exit, crash === 'after' ? 82 : 81)
    }
    if (i === 0) await force(db, run, [fire])
    else await fire()
    extra = Array.from(await ledger())
    lane.worker = start(config)
    const retry = await post(await lane.worker.url, { ...action, mode, run, time: '10:10', hold: 'H1' })
    responses = [retry]
  } else {
    calls.push(submit(action))
    if (pair) calls.push(submit({ ...action, hold: 'H2', proof: token('bob', id === 'R1' ? 'D1' : 'D2', 'H2') }))
    if (id === 'R2') calls.push(submit(action))
    if (i === 0) ({ responses, extra } = await force(db, run, calls, intervene))
    else responses = await Promise.all([...calls.map(f => f()), ...(intervene ? [intervene()] : [])])
    if (action.external) {
      const audit = await post(config.channelURL + '/audit', { run, decision: 'D1' })
      const reservations = Array.from(await db`select receipt from reservations where run=${run}`)
      extra = { audit, reservations }
    }
  }
  const payments = Array.from(await ledger())
  const final = await send({ op: 'result' })
  const outcome = classify(id, payments, responses, final, extra)
  return { run, outcome, payments, responses, final, extra }
}

export async function races(ctx) {
  const reports = []
  const forced = [], jobs = []
  function schedule(mode, id, lane) {
    const counts = {}, samples = {}
    const report = { mode, id, counts, samples }
    reports.push(report)
    const go = async (i, late) => {
      const row = await trial(ctx, mode, id, i, lane, late)
      if (late) report.forcedLast = row
      else if (!i) report.forced = row
      else {
        counts[row.outcome] = (counts[row.outcome] ?? 0) + 1
        samples[row.outcome] ??= row
      }
    }
    if (lane) return (async () => { for (let i = 0; i <= trials; i++) await go(i) })()
    forced.push(() => go(0))
    if (rereads(mode) && intervened.includes(id)) forced.push(() => go(0, true))
    for (let i = 1; i <= trials; i++) jobs.push(() => go(i))
  }
  for (const mode of modes) for (const id of ids) schedule(mode, id)
  // Alone, so that no unrelated run can make the database retry a forced schedule.
  for (const job of forced) await job()
  const restarts = modes.map(async mode => {
    const lane = { worker: start(ctx.config) }
    try {
      for (const id of ['R7', 'R8']) await schedule(mode, id, lane)
    } finally {
      lane.worker.child.kill()
      await lane.worker.exit
    }
  })
  const runners = Array.from({ length: 10 }, async () => {
    while (jobs.length) await jobs.shift()()
  })
  const settled = await Promise.allSettled([...runners, ...restarts])
  for (const r of settled) if (r.status === 'rejected') throw r.reason
  for (const r of reports) {
    const event = rereads(r.mode) ? 'withheld' : 'paid after event'
    const single = !['separate', 'one-transaction'].includes(r.mode)
    r.expectedForced = {
      R1: single ? 'once' : 'double', R2: 'same receipt', R3: event, R4: event, R5: event,
      R6: 'cancelled', R7: 'recovered', R8: 'recovered', control: 'both',
      'R9-resend': 'double', 'R9-reserve': 'reconciled'
    }[r.id]
    // Held after the last check, the payment has the locks and the other request waits for them.
    if (r.forcedLast) r.expectedForcedLast = r.id === 'R6' ? 'execution won' :
      r.id === 'R4' && r.mode === 'unlocked-clock' ? 'withheld' : 'paid first'
    r.violations = (r.counts.double ?? 0) + (r.counts['paid after event'] ?? 0)
    r.ok = !r.counts.invalid && r.forced.outcome === r.expectedForced &&
      r.forcedLast?.outcome === r.expectedForcedLast &&
      (!r.violations || ['double','paid after event'].includes(r.expectedForced)) &&
      Object.values(r.counts).reduce((a,b) => a+b, 0) === trials
    console.log(r.mode, r.id, r.forced.outcome, r.forcedLast?.outcome ?? '', r.counts)
  }
  return { trials, ok: reports.every(r => r.ok), reports }
}
