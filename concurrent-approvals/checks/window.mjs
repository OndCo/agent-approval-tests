import { transfer } from '../bank/channel.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide } from '../bank/decide.mjs'
import { bank } from '../bank/service.mjs'
import { digest, issuers } from '../bank/proof.mjs'
import { classify } from '../run-races.mjs'

const { keys, seal } = issuers()
const proposal = { amount: 'EUR 40000', payee: 'vendor', invoice_ref: '17' }
const person = { iss: 'directory', sub: 'first' }
const auth = { id: 'A', valid: '09:00 to 12:00', max: 'EUR 50000', payees: 'any', subject: person, signatories: 1 }
const a = { run: 'r', hold: 'h', token: 't', decision: 'd', end: '10:15', at: '10:10',
  origin: 'person', person, authority: seal('authority', auth), hash: digest(proposal) }
const req = { run: 'r', hold: 'h', op: 'present', proof: seal('issuer', a) }
const list = (A = 'valid') => seal('status', { run: 'r', list: { issued_at: '10:10', A, B: 'valid' } })
const snapshot = { state: 'pending', now: '10:10', status: list(), spec: { expires: '11:00', proposal },
  approvals: [], decisions: [] }
const check = (s, r = {}) => decide({ ...snapshot, ...s }, { ...req, ...r }, keys)

test('no production clock override', () => {
  assert.throws(() => bank(null, { testMode: false }), /test server/)
})

test('one affirmative read cannot settle R1, R3 or R4', () => {
  const earlier = check({})
  assert.deepEqual(earlier.use, ['d'])
  const used = [{ id: 'd', ends: '10:15', used: true }]
  assert.equal(check({ decisions: used }).evidence.reason, 'approval_already_used')
  assert.equal(check({ status: list('revoked') }).evidence.reason, 'authority_revoked_before_dispatch')
  assert.equal(check({ now: '10:15' }).evidence.reason, 'decision_ended')
  assert.equal(check({ now: '10:14' }).call.state, 'executed')
  assert.deepEqual(earlier.use, ['d'])
})

test('receipt takes precedence over revocation and decision end only for its token and hold', () => {
  const paid = { state: 'executed', outcome: { call: { state: 'executed' }, result: 'one', tokens: ['t'] },
    now: '10:30', status: list('revoked') }
  assert.equal(check(paid).result, 'one')
  assert.equal(check(paid, { hold: 'other' }).evidence.reason, 'approval_already_used')
  assert(!check(paid, { proof: seal('issuer', { ...a, token: 'new' }) }).result)
})

test('signer substitution, forged attestation, list substitution, missing decision and amended invoice fail closed', () => {
  assert.equal(check({}, { proof: seal('agent', a) }).evidence.reason, 'approval_not_issuer_signed')
  for (const changes of [{ authority: seal('agent', auth) }, { decision: undefined }, { end: undefined }])
    assert.equal(check({}, { proof: seal('issuer', { ...a, ...changes }) }).evidence.result, 'rejected')
  assert.equal(check({ status: seal('issuer', list().data) }).call.state, 'pending')
  assert.equal(check({ status: seal('status', { ...list().data, run: 'other' }) }).call.state, 'pending')
  const changed = { ...proposal, invoice_ref: '18' }
  assert.equal(check({ spec: { ...snapshot.spec, proposal: changed } }).call.state, 'pending')
})

test('R5 rechecks the first signer, requires distinct people and consumes both decisions', () => {
  const joint = { ...auth, signatories: '2 above EUR 20000' }
  const first = seal('issuer', { ...a, authority: seal('authority', joint) })
  const { save } = check({}, { proof: first })
  const other = { ...person, sub: 'second' }
  const second = seal('issuer', { ...a, person: other, decision: 'e', token: 'u', end: '11:00',
    authority: seal('authority', { ...joint, id: 'B', subject: other }) })
  const s = { approvals: [save] }
  assert.deepEqual(check(s, { proof: second }).use, ['e', 'd'])
  assert.equal(check(s, { proof: first }).call.state, 'pending')
  for (const event of [{ status: list('revoked') }, { now: '10:15' }]) {
    const v = check({ ...s, ...event }, { proof: second })
    assert.equal(v.call.state, 'pending')
    assert.equal(v.evidence.result, 'accepted')
  }
})

test('race accounting distinguishes overlap and checks actual receipt identity', () => {
  const payments = [{ result: 'x', issued: '10:10' }]
  const answer = { result: 'x' }
  assert.equal(classify('R2', payments, [answer, { result: 'y' }]), 'invalid')
  assert.equal(classify('R7', payments, [answer], answer, [{ result: 'y' }]), 'invalid')
  assert.equal(classify('R8', payments, [answer], answer, []), 'recovered')
  const timing = (paidBefore, paidAfter) => classify('R3', payments, [answer, { paidBefore, paidAfter }])
  assert.equal(timing(true, true), 'paid before event')
  assert.equal(timing(false, true), 'overlap unresolved')
  assert.equal(timing(false, false), 'paid after event')
  payments[0].issued = '10:11'
  assert.equal(timing(false, true), 'paid after event')
})

test('R9 timeout after acceptance and recovery of a pending reservation', async t => {
  const calls = []
  const payment = { run: 'r', decision: 'd', hash: a.hash }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.deepEqual(JSON.parse(options.body), payment)
    calls.push(url)
    if (url === '/send' && calls.length === 1) throw new DOMException('lost', 'TimeoutError')
    return Response.json({ receipt: url === '/lookup' ? 'first' : 'duplicate' })
  })
  assert.equal((await transfer('', payment, 'resend')).receipt, 'duplicate')
  assert.deepEqual(calls, ['/send', '/send'])
  calls.length = 0
  assert.equal((await transfer('', payment, 'reserve')).receipt, 'first')
  assert.deepEqual(calls, ['/send', '/lookup'])
  calls.length = 0
  await transfer('', payment, 'reserve', true)
  assert.deepEqual(calls, ['/lookup'])
})

test('R9 inconclusive lookup does not send again', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    if (url === '/send') throw new DOMException('lost', 'TimeoutError')
    return Response.json({})
  })
  await assert.rejects(transfer('', {}, 'reserve'), /Unresolved/)
  assert.deepEqual(calls, ['/send', '/lookup'])
})

test('the payment time in R4 is the stored reading, or the clock at release if that is later', () => {
  const at = (observed, released, paidAfter = true) => classify('R4', [{ result: 'x', observed }],
    [{ result: 'x' }, { paidBefore: false, paidAfter }], undefined, released && { released, waited: false })
  assert.equal(at('10:14', '10:14'), 'overlap unresolved')
  assert.equal(at('10:15', '10:15'), 'paid after event')
  assert.equal(at('10:10', '10:15'), 'paid after event')
  assert.equal(at('10:14', undefined, false), 'overlap unresolved')
})
