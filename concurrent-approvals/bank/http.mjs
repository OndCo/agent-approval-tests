import { createServer } from 'node:http'
import { once } from 'node:events'

export async function listen(handler) {
  const server = createServer(async (req, res) => {
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = raw && JSON.parse(raw)
      const answer = await handler(body, req.url, res)
      if (answer === undefined) return
      res.writeHead(body?.op === 'open' ? 202 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(answer))
    } catch (e) {
      console.error(e)
      res.writeHead(500).end(String(e))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close() { server.close(); server.closeAllConnections() }
  }
}

export async function post(url, body, timeout = 15000) {
  const response = await fetch(url, { method: 'POST', body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout) })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}

export async function statusServer(seal) {
  const lists = new Map()
  let n = 0
  const server = await listen((_, path, res) => {
    const entry = lists.get(path)
    if (!entry) throw Error('Unknown list')
    if (entry === 'none') { res.destroy(); return }
    return entry
  })
  return { ...server, publish(run, list) {
    const path = '/' + ++n
    lists.set(path, list === 'none' ? list : seal('status', { run, list }))
    return path
  } }
}
