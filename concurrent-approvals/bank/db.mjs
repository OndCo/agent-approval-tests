import postgres from 'postgres'

export function pool(schema, max = 10) {
  if (!/^lab_[a-f0-9]+$/.test(schema)) throw Error('Invalid schema')
  const ssl = process.env.PGSSLMODE
  return postgres({ max, ssl: ssl === 'disable' ? false : ssl, fetch_types: false, onnotice() {},
    connection: { search_path: schema, statement_timeout: 12000, lock_timeout: 10000 } })
}
