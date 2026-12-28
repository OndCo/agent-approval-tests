import { randomBytes } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { download } from './inputs.mjs'
import { issuers } from './bank/proof.mjs'
import { pool } from './bank/db.mjs'
import { statusServer } from './bank/http.mjs'
import { bank } from './bank/service.mjs'
import { channel } from './bank/channel.mjs'
import { fixtures } from './run-fixtures.mjs'
import { races } from './run-races.mjs'

const started = Date.now()
const data = await download()
const schema = 'lab_' + randomBytes(10).toString('hex')
const sql = pool(schema, 16), observer = pool(schema, 8)
const { keys, seal } = issuers()
let server, status, rail, created = false
const write = async (name, report) => {
  await writeFile('results/' + name + '.json', JSON.stringify(report, null, 1) + '\n')
  if (!report.ok) process.exitCode = 1
}
try {
  await mkdir('results', { recursive: true })
  await observer`create schema ${observer(schema)}`
  created = true
  await observer.unsafe(await readFile('bank/schema.sql', 'utf8'))
  const [settings] = await sql`show transaction_isolation`
  if (settings.transaction_isolation !== 'read committed') throw Error('Expected default read committed')
  status = await statusServer(seal)
  rail = await channel()
  const config = { schema, keys, testMode: true, statusURL: status.url, channelURL: rail.url }
  server = await bank(sql, config)
  const context = { config, data, observer, server, status, seal }
  await write('fixtures', await fixtures(context))
  await write('races', await races(context))
} finally {
  server?.close()
  status?.close()
  rail?.close()
  await sql.end({ timeout: 2 })
  try {
    if (created) await observer`drop schema ${observer(schema)} cascade`
  } finally {
    await observer.end({ timeout: 2 })
  }
  console.log('Elapsed seconds', (Date.now() - started) / 1000)
}
