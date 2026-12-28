import { randomUUID } from 'node:crypto'
import { listen, post } from './http.mjs'

export function channel() {
  const transfers = new Map()
  return listen(({ run, decision, hash }, path) => {
    const key = JSON.stringify([run, decision])
    if (!transfers.has(key)) transfers.set(key, { receipts: [], lookups: 0 })
    const record = transfers.get(key)
    if (path === '/send') {
      const receipt = randomUUID()
      record.receipts.push(receipt)
      record.hash = hash
      if (record.receipts.length === 1) return
      return { receipt }
    }
    if (path === '/lookup') {
      record.lookups++
      return { receipt: record.receipts[0] }
    }
    if (path === '/audit') return record
    throw Error('Unknown operation')
  })
}

export async function transfer(url, payment, strategy, resume) {
  const lookup = () => post(url + '/lookup', payment)
  let result
  try {
    result = resume ? await lookup() : await post(url + '/send', payment, 100)
  } catch (e) {
    if (e.name !== 'TimeoutError' || resume) throw e
    result = strategy === 'reserve' ? await lookup() : await post(url + '/send', payment)
  }
  if (!result.receipt) throw Error('Unresolved transfer')
  return result
}
