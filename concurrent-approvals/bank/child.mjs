import { pool } from './db.mjs'
import { bank } from './service.mjs'

process.on('disconnect', () => process.exit(0))
process.once('message', async config => {
  const sql = pool(config.schema, 2)
  const server = await bank(sql, { ...config, allowCrash: true })
  process.send(server.url)
})
