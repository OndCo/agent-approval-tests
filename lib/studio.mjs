import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function environment() {
  const baseUrl = required('STUDIO_URL');
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(baseUrl)?.[1];
  if (!port || Number(port) > 65535) throw new Error('Expected STUDIO_URL like http://127.0.0.1:3000');
  return {
    baseUrl,
    orgId: required('STUDIO_ORG'),
    apiKey: required('STUDIO_API_KEY'),
    session: required('STUDIO_SESSION'),
    reviewerId: required('STUDIO_REVIEWER'),
    version: required('STUDIO_VERSION')
  };
}

export async function temporary(task) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-'));
  try {
    return await task(realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function studio(env) {
  async function request(path, method = 'GET', body) {
    const response = await fetch(env.baseUrl + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        'content-type': 'application/json', origin: env.baseUrl,
        cookie: 'next-auth.session-token=' + env.session
      },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(`${method} ${path}: HTTP ${response.status} ${data.code ?? ''} ${data.path ?? ''}`);
    }
    return data;
  }

  async function register(prefix) {
    const agentId = prefix + '-' + randomUUID();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await request('/api/identities', 'POST', {
      agent_id: agentId, public_key: publicKey.export({ type: 'spki', format: 'pem' })
    });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    return { agentId, privateKeyBase64: Buffer.from(pem).toString('base64') };
  }

  async function withRule(agent, type, rules, task) {
    const { policy_id } = await request('/api/policies', 'POST', {
      name: `${type} for ${agent.agentId}`, policy_type: type,
      rules: JSON.stringify(rules), agent_ids: JSON.stringify([agent.agentId])
    });
    try {
      return await task();
    } finally {
      await request('/api/policies', 'PATCH', { id: policy_id, active: 0 });
    }
  }

  function approve(id) {
    return request('/api/approvals/' + id, 'POST', {
      decision: 'allow', reasoning: 'Checked the amount and account against the request.'
    });
  }

  return { request, register, withRule, approve };
}

export function save(suite, version, rows) {
  const file = new URL(`../results/${suite}.json`, import.meta.url);
  const result = { studio: version, osuite: '3.1.0', rows };
  writeFileSync(file, JSON.stringify(result, null, 2) + '\n');
  const passed = rows.filter(row => row.pass).length;
  console.log(`${suite}: ${passed} of ${rows.length}`);
  if (passed !== rows.length) process.exitCode = 1;
}
