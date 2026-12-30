import { load } from 'js-yaml'
import { digest } from './bank/proof.mjs'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const pin = 'c4235383a4b62737ffa0f0f97c9aaf9c337f95ad2dddcfd7993b9245311d33a0'
export const faults = ['sub-only', 'ignore-age', 'trust-agent', 'last-only', 'token-only', 'ignore-end']
export { modes, rereads } from './bank/service.mjs'

export function parse(raw) {
  const text = raw.replaceAll('\r\n', '\n')
  const yaml = text.match(/^```ya?ml[ \t]*\n(common:\n[\s\S]*?)^```/m)?.[1] ?? text
  const hash = createHash('sha256').update(yaml).digest('hex')
  if (hash !== pin) throw Error('Unexpected fixture SHA-256 ' + hash)
  return load(yaml)
}

export async function download() {
  if (process.env.FIXTURE_FILE) return parse(await readFile(process.env.FIXTURE_FILE, 'utf8'))
  for (let page = 1; ; page++) {
    const url = 'https://api.github.com/repos/openid/aauth/issues/8/comments?per_page=100&page=' + page
    const response = await fetch(url, { signal: AbortSignal.timeout(12000) })
    if (!response.ok) throw Error('Comments HTTP ' + response.status)
    const comments = await response.json()
    for (const { body } of comments) {
      if (body.includes('case_11j:') && body.includes('case_3k:')) return parse(body)
    }
    if (comments.length < 100) throw Error('Pinned comment missing')
  }
}

// Reuse the two-signer inputs for the three additional timelines.
export function extension(data) {
  const { authority, steps } = data.case_6
  function path(second, pay, execute = false) {
    const [a, b] = structuredClone(steps)
    a.approve.decision_end = '10:15'
    a.expect.executions = 0
    b.approve.decision_end = '11:00'
    b.approve.approval_time = b.check.time = b.check.authority_status.issued_at = second
    b.expect.call.state = pay ? 'executed' : 'pending'
    b.expect.executions = Number(pay)
    const rows = [a, b]
    if (execute) rows.push({ execute: { time: '10:20' }, check: steps[1].check,
      expect: { call: { state: 'pending' }, executions: 0 } })
    return { steps: rows }
  }
  return { authority, '11k-second-after-first-end': path('10:20', false),
    '11k-control': path('10:14', true), '11k-execute-after-first-end': path('10:14', false, true) }
}

export function paths(data) {
  const rows = []
  for (const [name, group] of Object.entries({ ...data, case_11k: extension(data) })) {
    if (!name.startsWith('case_')) continue
    const add = (id, sub) => rows.push({ id, authority: group.authority, links: sub.links,
      policy: sub.policy ?? group.policy, steps: sub.steps })
    if (group.then_either) {
      for (const [id, tail] of Object.entries(group.then_either))
        add(id, { steps: [...group.steps, ...tail] })
    } else if (group.steps) add(name.slice(5), group)
    else for (const [id, sub] of Object.entries(group)) if (sub.steps) add(id, sub)
  }
  return rows
}

export function client(common, row, run, seal) {
  const tokens = new Map(), decisions = new Map()
  function issue(a, hold) {
    const token = a.token ?? 'T' + (tokens.size + 1)
    const decision = a.decision ?? token
    if (tokens.has(token)) return tokens.get(token)
    let base = decisions.get(decision)
    if (!base) {
      const id = row.authority.find(k => common.authority[k].subject === a.by) ?? row.authority[0]
      const att = common.authority[id]
      const key = row.links?.[0]
      let link
      if (key) {
        const { trusted_by_verifier, ...fields } = common.links[key]
        link = seal(trusted_by_verifier === false ? 'outsider' : 'link', { ...fields, id: key })
      }
      base = { run, decision, person: common.approvers[a.by], at: a.approval_time,
        origin: a.origin === 'unstated' ? undefined : a.origin ?? common.defaults.origin, hash: digest(common.proposals[a.proposal]),
        end: a.decision_end ?? common.defaults.decision_end, link,
        authority: seal('authority', { ...att, id, subject: common.approvers[att.subject] ?? att.subject }) }
      decisions.set(decision, base)
    }
    const proof = seal(a.signed_by ?? common.defaults.signed_by, { ...base, token, hold,
      exp: a.token_exp, end: a.decision_end === 'none' ? undefined : a.decision_end ?? base.end })
    tokens.set(token, proof)
    return proof
  }
  function open(h = common.hold) {
    return { op: 'open', run, hold: h.id ?? 'H1', time: h.opened,
      spec: { proposal: common.proposals[h.proposal ?? 'P1'], expires: h.expires, policy: row.policy } }
  }
  return { issue, open }
}

export function* script(common, row, run, seal) {
  const { issue, open } = client(common, row, run, seal)
  yield { req: open() }
  let proposal = 'P1'
  for (const [i, step] of row.steps.entries()) {
    if (step.hold) { yield { req: open(step.hold) }; continue }
    const a = step.approve ?? step.present
    const hold = a?.hold ?? 'H1'
    if (a?.proposal && proposal !== a.proposal) {
      proposal = a.proposal
      yield { req: { op: 'amend', run, hold, proposal: common.proposals[proposal] } }
    }
    const op = ['approve', 'present', 'execute', 'cancel'].find(k => step[k]) ?? 'tick'
    const req = { op, run, hold, time: step.check?.time ?? step.cancel?.time,
      events: step.check?.link_events, proof: a && issue(a, hold),
      defer: !!(step.approve && row.steps[i + 1]?.execute) }
    yield { req, list: step.check?.authority_status, expect: step.expect, step: i + 1 }
  }
}

export function differences(expected, actual, path = '') {
  return Object.entries(expected).flatMap(([key, value]) =>
    value && typeof value === 'object' ? differences(value, actual?.[key], path + key + '.') :
    actual?.[key] === value ? [] : [{ field: path + key, expected: value, actual: actual?.[key] ?? null }])
}
