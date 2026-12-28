import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'

// jsonb can reorder keys in a saved proof.
const bytes = x => Buffer.from(JSON.stringify(x, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v))

export const digest = x => createHash('sha256').update(bytes(x)).digest('hex')

export function issuers() {
  const keys = {}, privateKeys = {}
  for (const role of ['issuer', 'agent', 'authority', 'link', 'outsider', 'status']) {
    const pair = generateKeyPairSync('ed25519')
    keys[role] = pair.publicKey.export({ format: 'pem', type: 'spki' })
    privateKeys[role] = pair.privateKey
  }
  return {
    keys,
    seal(role, data) {
      return { data, sig: sign(null, bytes(data), privateKeys[role]).toString('base64') }
    }
  }
}

export function authentic(key, proof) {
  return !!proof?.data && typeof proof.sig === 'string' &&
    verify(null, bytes(proof.data), key, Buffer.from(proof.sig, 'base64'))
}
