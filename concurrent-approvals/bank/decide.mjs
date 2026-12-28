import { authentic, digest } from './proof.mjs'

const minutes = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
const old = (now, then, max) => max != null && minutes(now) - minutes(then) > max
const same = (a, b) => a.iss === b.iss && a.sub === b.sub && !!a.iss && !!a.sub
const within = (range, t) => range.slice(0, 5) <= t && t < range.slice(-5)
const mismatch = 'approver_not_authority_subject'
const spent = 'approval_already_used'
const waiting = 'awaiting_authorised_approver'

function identity(person, subject, link, policy, events, now, keys, fault) {
  if (same(person, subject) || (fault === 'sub-only' && person.sub === subject.sub)) return
  if (!authentic(keys.link, link)) return mismatch
  const l = link.data
  const ends = l.same_person
  if (!ends.some(x => same(x, person)) || !ends.some(x => same(x, subject))) return mismatch
  if (l.made_by !== 'person') return within(l.valid, now) ? undefined : mismatch
  if (!l.created || l.created > now) return 'identity_link_undated'
  if (!ends.every(x => l.authenticated[x.iss])) return 'identity_link_unauthenticated'
  if (old(now, l.created, policy.max_link_age_minutes)) return 'identity_link_expired'
  if (ends.some(x => !l.revalidation[x.iss] || l.revalidation[x.iss] === 'none')) {
    if (policy.require_revalidation_channel) return 'identity_link_no_revalidation_channel'
    if (policy.max_link_age_minutes == null) return 'identity_link_unbounded'
  }
  if (events.some(e => e.link === l.id && ends.some(x => x.iss === e.at) &&
    l.created < e.time && e.time <= now)) return 'identity_link_needs_revalidation'
}

export function statusReason(list, id, now, policy, fault) {
  if (!list) return 'authority_status_unavailable'
  if (!list.issued_at || list.issued_at > now) return 'authority_status_undated'
  if (list.valid_until && now >= list.valid_until) return 'authority_status_expired'
  if (fault !== 'ignore-age' && old(now, list.issued_at, policy.max_status_age_minutes))
    return 'authority_status_stale'
  if (!Object.hasOwn(list, id)) return 'authority_status_missing_entry'
  if (list[id] === 'not_yet_valid') return 'authority_not_yet_valid_at_approval'
  if (list[id] !== 'valid') return 'authority_revoked_before_dispatch'
}

export function decide(snapshot, req, keys, fault) {
  const { spec, state, outcome, approvals, decisions, now, status } = snapshot
  const { policy = {}, proposal, expires } = spec
  const { run, hold, op, proof, events = [] } = req
  const reject = reason => ({
    evidence: { result: 'rejected', reason },
    call: policy.further_approval === 'none'
      ? { state: 'ended', reason: 'no_further_approval_path' }
      : { state: 'pending', reason: waiting }
  })
  const pending = reason => ({ state: 'pending', reason })
  const ended = reason => ({ call: { state: 'ended', reason } })
  const last = approvals.at(-1)?.proof
  const current = proof ?? last
  const p = current?.data
  if (proof && !authentic(keys.issuer, proof) &&
      !(fault === 'trust-agent' && authentic(keys.agent, proof)))
    return reject('approval_not_issuer_signed')
  if (proof && (p.run !== run || p.hold !== hold)) return reject(spent)
  if (state !== 'pending') {
    if (outcome.tokens && proof && !outcome.tokens.includes(p.token)) return reject(spent)
    return outcome
  }
  if (now >= expires) return ended('hold_expired')
  if (op === 'cancel') return ended('proposal_cancelled')
  if (op === 'tick' || !current) return { call: outcome?.call ?? pending(waiting) }

  const hash = digest(proposal)
  const list = authentic(keys.status, status) && status.data.run === run ? status.data.list : null
  function check(item) {
    const a = item.data
    const auth = a.authority?.data
    const d = decisions.find(x => x.id === a.decision)
    if (!authentic(keys.issuer, item) &&
        !(fault === 'trust-agent' && authentic(keys.agent, item))) return 'approval_not_issuer_signed'
    if (a.run !== run || a.hold !== hold || !a.token || (a.exp && now >= a.exp)) return spent
    if (!a.decision || !a.end || a.end === 'none') return 'decision_end_missing'
    if (fault !== 'ignore-end' && (now >= a.end || (d && now >= d.ends))) return 'decision_ended'
    if (d?.used && fault !== 'token-only') return spent
    if (a.origin !== 'person') return a.origin === 'policy' ? 'decided_by_policy' : 'decision_origin_missing'
    if (a.hash !== hash) return 'proposal_mismatch'
    if (!authentic(keys.authority, a.authority)) return 'invalid_authority'
    const why = identity(a.person, auth.subject, a.link, policy, events, now, keys, fault)
    if (why) return why
    if (!a.at || a.at > now || !within(auth.valid, a.at) || !within(auth.valid, now))
      return 'authority_not_yet_valid_at_approval'
    const [currency, amount] = proposal.amount.split(' ')
    const [unit, limit] = auth.max.split(' ')
    if (currency !== unit || !(+amount <= +limit) ||
        (auth.payees !== 'any' && proposal.payee.includes('(new payee)'))) return 'payee_outside_scope'
    return statusReason(list, auth.id, now, policy, fault)
  }

  const reason = check(current)
  if (reason) {
    const answer = reject(reason)
    if (proof && (reason.startsWith('authority_status_') || reason === 'authority_not_yet_valid_at_approval'))
      answer.save = { proof, accepted: false }
    return answer
  }
  const accepted = { evidence: { result: 'accepted' } }
  const save = { proof: current, accepted: true }
  const voters = [p]
  let different = false
  for (const prior of approvals) {
    const a = prior.proof.data
    if (!prior.accepted || voters.some(v => same(v.person, a.person) || v.decision === a.decision)) continue
    if (a.hash !== hash) { different = true; continue }
    if (fault === 'last-only' || !check(prior.proof)) voters.push(a)
  }
  const rule = p.authority.data.signatories
  const needed = rule === 1 || +proposal.amount.split(' ')[1] <= +rule.split(' ').at(-1) ? 1 : 2
  if (voters.length < needed || req.defer) {
    const why = different ? 'approvals_bound_to_different_proposals' :
      voters.length < needed ? 'awaiting_second_signatory' : undefined
    return { ...accepted, save, call: pending(why) }
  }
  const selected = voters.slice(0, needed)
  return { ...accepted, save, call: { state: 'executed' },
    tokens: selected.map(x => x.token), use: selected.map(x => x.decision) }
}
