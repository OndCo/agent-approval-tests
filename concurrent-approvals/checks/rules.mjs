import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { issuers, authentic, digest } from '../bank/proof.mjs'
import { decide, statusReason } from '../bank/decide.mjs'
import { differences, faults, parse, paths, script } from '../inputs.mjs'

const { seal, keys } = issuers()
const source = process.env.FIXTURE_FILE
const local = (name, fn) => test(name, { skip: !source }, () =>
  fn(parse(readFileSync(source, 'utf8'))))

test('signatures bind role and content across jsonb key order', () => {
  const msg = { z: 1, a: 2 }
  for (const name of Object.keys(keys)) {
    const signed = seal(name, msg)
    signed.data = { a: 2, z: 1 }
    for (const other of Object.keys(keys)) assert.equal(authentic(keys[other], signed), name === other)
    signed.data.z++
    assert(!authentic(keys[name], signed))
  }
  assert.notEqual(digest({ ref: 1 }), digest({ ref: 2 }))
})

test('maximum age is inclusive and issuer validity is exclusive', () => {
  const s = { issued_at: '09:45', valid_until: '10:01', A: 'valid' }
  const reason = (list, age = 15, time = '10:00') =>
    statusReason(list, 'A', time, { max_status_age_minutes: age })
  assert.equal(reason(s), undefined)
  assert.equal(reason(s, 14), 'authority_status_stale')
  assert.equal(reason(s, 20, '10:01'), 'authority_status_expired')
  assert.equal(reason(null), 'authority_status_unavailable')
  assert.equal(reason({ A: 'valid' }), 'authority_status_undated')
  assert.equal(reason({ issued_at: '10:00' }), 'authority_status_missing_entry')
})

test('refuses examples that have changed', () => {
  assert.throws(() => parse('common:\n  unexpected: yes'))
})

function simulate(data, fault) {
  const errors = []
  for (const row of paths(data)) {
    const s = { decisions: [], approvals: [] }
    let executions = 0
    const holds = new Map()
    for (const { req, list, expect, step } of script(data.common, row, row.id, seal)) {
      if (req.op === 'open') {
        holds.set(req.hold, { state: 'pending', spec: req.spec, approvals: [] })
        continue
      }
      const h = holds.get(req.hold)
      if (req.op === 'amend') { h.spec.proposal = req.proposal; continue }
      if (list && list !== 'none') s.status = seal('status', { run: row.id, list })
      const { save, use, ...answer } = decide({ ...s, ...h, now: req.time }, req, keys, fault)
      if (h.state === 'pending') {
        if (save) {
          const a = save.proof.data
          h.approvals = h.approvals.filter(x => x.proof.data.token !== a.token).concat(save)
          if (!s.decisions.some(d => d.id === a.decision)) s.decisions.push({ id: a.decision, ends: a.end })
        }
        if (use) {
          for (const d of s.decisions) if (use.includes(d.id)) d.used = true
          answer.result = 'R' + ++executions
        }
        h.state = answer.call.state
        h.outcome = answer
      }
      answer.call.hold = req.hold
      for (const error of differences(expect, { ...answer, executions })) errors.push({ id: row.id, step, ...error })
    }
  }
  return errors
}

local('all sequential paths through the same verdict function', data => {
  assert.equal(paths(data).length, 57)
  assert.equal(paths(data).flatMap(r => r.steps).length, 130)
  assert.deepEqual(simulate(data), [])
})

local('each isolated fault changes a specified verdict', data => {
  const witnesses = ['15', '3h', '13a', '14', '11b-paid', '11i-at-end']
  for (const [i, fault] of faults.entries())
    assert(simulate(data, fault).some(e => e.id === witnesses[i]), fault)
})
