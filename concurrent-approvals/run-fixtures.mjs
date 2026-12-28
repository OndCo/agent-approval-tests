import { differences, faults, modes, paths, pin, script } from './inputs.mjs'
import { post } from './bank/http.mjs'

export async function fixtures({ data, observer, server, status, seal }) {
  const rows = paths(data)
  const reports = []
  for (const name of [...modes, ...faults]) {
    const fault = faults.includes(name) ? name : undefined
    const mode = fault ? 'locked' : name
    const cases = []
    for (const row of rows) {
      const run = name + '-' + row.id
      const steps = []
      for (const { req, list, expect, step } of script(data.common, row, run, seal)) {
        const path = list && status.publish(run, list)
        const answer = await post(server.url, { ...req, path, mode, fault })
        if (!expect) continue
        const payments = await observer`select result from ledger where run=${run} order by seq`
        const actual = { ...answer, executions: payments.length }
        if (answer.result)
          actual.result = 'R' + (payments.findIndex(p => p.result === answer.result) + 1)
        const errors = differences(expect, actual)
        if (actual.call.state === 'executed' && (!answer.result || actual.result === 'R0'))
          errors.push({ field: 'result', expected: 'ledger receipt', actual: answer.result })
        steps.push({ step, evidence: answer.evidence, call: actual.call, executions: payments.length,
          result: actual.result, receipt: answer.result, errors })
      }
      cases.push({ id: row.id, steps })
    }
    const failed = cases.filter(c => c.steps.some(s => s.errors.length)).map(c => c.id)
    console.log(name, failed.length, 'mismatched paths', failed.join(' '))
    reports.push({ name, mode, fault, failed, ok: fault ? failed.length > 0 : failed.length === 0, cases })
  }
  return { pin, paths: rows.length, ok: reports.every(r => r.ok), reports }
}
