import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { decide } from './decide.mjs'
import { authentic } from './proof.mjs'
import { listen } from './http.mjs'
import { transfer } from './channel.mjs'

export const modes = ['separate', 'guarded', 'one-transaction', 'serializable', 'locked', 'unlocked-clock']
export const rereads = mode => mode === 'locked' || mode === 'unlocked-clock'

class Stale extends Error {}

// Serialization failures are the database asking for another attempt. These tables are small
// enough to be scanned whole, so unrelated runs conflict too and need to spread out.
async function retry(work) {
  for (let n = 0; ; n++) {
    try { return await work() } catch (e) { if (e.code !== '40001' || n === 60) throw e }
    await delay(Math.random() * 2 ** Math.min(n, 7))
  }
}

async function refresh(sql, url, keys, { run, time, path, mode }) {
  let status = null
  if (path) {
    try {
      const response = await fetch(url + path, { signal: AbortSignal.timeout(1500) })
      if (response.ok) status = await response.json()
    } catch { /* A transport failure leaves the previous list available. */ }
    if (status && (!authentic(keys.status, status) || status.data.run !== run))
      throw Error('Invalid status signature or scope')
  }
  const issued = status?.data.list.issued_at ?? ''
  // Kept out of the update: a feed that reads the ledger would add a conflict of its own.
  const [paid] = await sql`select exists(select 1 from ledger where run=${run}) as paid`
  const save = work => mode === 'serializable'
    ? retry(() => sql.begin('isolation level serializable', work)) : work(sql)
  // Time moves on its own, whether or not the new list has to wait for a lock.
  await save(db => db`update clock set instant=greatest(instant,${time}) where run=${run}`)
  if (status) await save(db => db`update feed set status=${sql.json(status)} where run=${run} and
    (status is null or coalesce(status #>> '{data,list,issued_at}','') < ${issued})`)
  return paid.paid
}

async function read(sql, { run, hold }) {
  const [row] = await sql`select h.*, c.instant as now, f.status,
    coalesce((select jsonb_agg(item order by ordinal) from approvals
      where run=h.run and hold=h.hold),'[]') approvals,
    coalesce((select jsonb_agg(to_jsonb(d)) from decisions d where run=h.run),'[]') decisions
    from holds h join feed f using(run) join clock c using(run) where h.run=${run} and h.hold=${hold}`
  if (!row) throw Error('Unknown hold')
  return row
}

async function remember(sql, run, save) {
  if (!save) return
  const a = save.proof.data
  await sql`insert into decisions(run,id,ends) values(${run},${a.decision},${a.end})
    on conflict do nothing`
}

async function lock(sql, req, initial) {
  const { run, hold, mode } = req
  await sql`select hold from holds where run=${run} and hold=${hold} for update`
  await sql`select token from approvals where run=${run} and hold=${hold} order by token for update`
  // An absent decision cannot be locked. Concurrent creators meet on its primary key.
  await remember(sql, run, initial.save)
  await sql`select id from decisions where run=${run} and
    (id=${req.proof?.data.decision ?? null} or id in
      (select item #>> '{proof,data,decision}' from approvals where run=${run} and hold=${hold}))
    order by id for update`
  await sql`select run from feed where run=${run} for update`
  if (mode === 'locked') await sql`select run from clock where run=${run} for update`
}

async function write(sql, req, s, verdict, at) {
  const { run, hold, external, mode } = req
  const { use, save, ...answer } = verdict
  if (s.state === 'sending' && external && answer.tokens?.includes(req.proof?.data.token))
    return { resume: true }
  if (s.state !== 'pending') return answer
  const state = external && use ? 'sending' : answer.call.state
  answer.call.hold = hold
  if (use && !external) answer.result = randomUUID()
  if (state === 'sending') answer.call.state = 'sending'
  const changed = await sql`update holds set state=${state}, revision=revision+1, outcome=${sql.json(answer)}
    where run=${run} and hold=${hold} and state='pending' and revision=${s.revision} returning hold`
  if (!changed.length) return null
  if (save) {
    await remember(sql, run, save)
    await sql`insert into approvals(run,hold,token,item)
      values(${run},${hold},${save.proof.data.token},${sql.json(save)})
      on conflict(run,token) do update set item=excluded.item where approvals.hold=excluded.hold`
  }
  if (use) {
    if (external === 'reserve') {
      await sql`insert into reservations(run,decision,hold) values(${run},${use[0]},${hold})`
    } else if (!external) {
      const [paid] = await sql`insert into ledger(run,hold,token,result,proposal,checked,observed,issued)
        select run,${hold},${answer.tokens[0]},${answer.result},${sql.json(s.spec.proposal)},${s.now},
        instant,status #>> '{data,list,issued_at}' from feed join clock using(run) where run=${run}
        returning observed`
      // This clock may have moved since the check, so the recorded reading has to pass as well.
      if (mode === 'unlocked-clock' && !at(paid.observed).use) throw new Stale()
    }
    if (external !== 'resend') {
      for (const id of use.sort()) {
        const claimed = await sql`update decisions set used=true where run=${run} and id=${id}
          and (not used or ${mode !== 'guarded'}) returning id`
        if (!claimed.length) throw new Stale()
      }
    }
    if (req.crash === 'before') process.exit(81)
  }
  return answer
}

async function dispatch(sql, url, req, answer) {
  const { run, hold, external, proof } = req
  const decision = proof.data.decision
  const result = await transfer(url, { run, decision, hash: proof.data.hash }, external, answer.resume)
  const final = { call: { state: 'executed', hold }, tokens: [proof.data.token], result: result.receipt }
  await sql.begin(async tx => {
    await tx`update reservations set receipt=${result.receipt} where run=${run} and decision=${decision}`
    await tx`update decisions set used=true where run=${run} and id=${decision}`
    await tx`update holds set outcome=${tx.json(final)}, state='executed' where run=${run} and hold=${hold}`
  })
  return final
}

export function bank(sql, { testMode, keys, statusURL, channelURL, allowCrash = false }) {
  if (testMode !== true) throw Error('Only a test server can use a supplied clock')
  return listen(async req => {
    const { op, run, hold, time, mode, fault, gate, late } = req
    if (!modes.includes(mode)) throw Error('Unknown strategy')
    if (req.external && !['reserve','resend'].includes(req.external)) throw Error('Unknown channel strategy')
    if (req.crash && !allowCrash) throw Error('Crash injection disabled')
    if (op === 'open') {
      await sql.begin(async tx => {
        await tx`insert into clock(run,instant) values(${run},${time})
          on conflict(run) do update set instant=greatest(clock.instant,excluded.instant)`
        await tx`insert into feed(run) values(${run}) on conflict do nothing`
        await tx`insert into holds(run,hold,spec) values(${run},${hold},${tx.json(req.spec)})`
        await tx`delete from decisions where run=${run} and used and ends<=${time}`
      })
      return { call: { state: 'pending', hold } }
    }
    if (op === 'amend') {
      await sql`update holds set spec=jsonb_set(spec,'{proposal}',${sql.json(req.proposal)}),
        revision=revision+1 where run=${run} and hold=${hold} and state='pending'`
      return { hold }
    }
    if (op === 'result') {
      const s = await read(sql, req)
      return s.outcome ?? { call: { state: s.state, hold } }
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('Missing test time')
    const paidBefore = await refresh(sql, statusURL, keys, req)
    if (op === 'refresh' || op === 'advance') {
      const [after] = await sql`select instant,status #>> '{data,list,issued_at}' as issued,
        exists(select 1 from ledger where run=${run}) as paid from feed join clock using(run) where run=${run}`
      if (after.instant !== time || (op === 'refresh' && after.issued !== time))
        throw Error('Intervening event was not installed')
      return { paidBefore, paidAfter: after.paid }
    }
    if (!['approve','present','execute','cancel','tick'].includes(op)) throw Error('Unknown operation')
    const check = async (db, held = !late) => {
      const s = await read(db, req)
      const at = now => decide({ ...s, now }, req, keys, fault)
      if (gate && held) await db`select pg_advisory_xact_lock_shared(${gate}::bigint)`
      return [s, at(s.now), at]
    }
    const attempt = async db => {
      let checked = await check(db)
      if (rereads(mode)) {
        await lock(db, req, checked[1])
        checked = await check(db, !!late)
      }
      return write(db, req, ...checked)
    }
    for (let n = 0; n < 4; n++) {
      let answer
      try {
        if (mode === 'separate' || mode === 'guarded') {
          const checked = await sql.begin(tx => check(tx))
          answer = await sql.begin(tx => write(tx, req, ...checked))
        } else if (mode === 'serializable')
          answer = await retry(() => sql.begin('isolation level serializable', attempt))
        else answer = await sql.begin(attempt)
      } catch (e) { if (!(e instanceof Stale)) throw e }
      if (!answer) continue
      if (req.crash === 'after' && answer.result) process.exit(82)
      if (req.external && (answer.resume || answer.call.state === 'sending'))
        return dispatch(sql, channelURL, req, answer)
      return answer
    }
    throw Error('Hold kept changing')
  })
}
