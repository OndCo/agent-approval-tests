import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createStripeRefundTools } from 'osuite/governed-tools';
import { environment, save, studio, temporary } from '../lib/studio.mjs';
import { passes } from '../check.mjs';
import { refundServer } from './payee.mjs';

const env = environment();
const api = studio(env);
const count = Number(process.argv[2] ?? 30);
if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error('Use a count from 1 to 30.');

async function withReader(task) {
  const key = 'NATIVE_RESOURCE_OWNERS';
  const { settings } = await api.request('/api/settings');
  const previous = settings.find(setting => setting.key === key)?.value ?? '[]';
  const reader = generateKeyPairSync('ed25519');
  const resourceId = 'payee-' + randomUUID();
  const owner = {
    resource_id: resourceId, evidence_class: 'keyed_readback',
    public_key: reader.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  };
  const update = value => api.request('/api/settings', 'POST', { key, value });
  await update(JSON.stringify([...JSON.parse(previous), owner]));
  try {
    return await task({ resourceId, readerPrivateKey: reader.privateKey });
  } finally {
    await update(previous);
  }
}

async function call(operation) {
  try {
    const result = await operation();
    return { ok: true, code: result.outcome, state: result.verification?.state };
  } catch (error) {
    return { ok: false, code: error.code ?? error.name, actionId: error.status?.actionId };
  }
}

async function unchanged({ submit }) {
  return { outcome: (await submit()).code };
}

async function changedPayment({ submit, args, open, id, closeAll }) {
  const changed = { ...args, payment_intent: 'pi_other_' + id.replaceAll('-', '_') };
  const same = await submit({ args: changed, waitMs: 0 });
  closeAll();
  const fetch = globalThis.fetch;
  const errors = [];
  globalThis.fetch = async (url, options) => {
    const reply = await fetch(url, options);
    if (!reply.ok && String(url.url ?? url).startsWith(env.baseUrl + '/')) {
      const { code } = await reply.clone().json().catch(() => ({}));
      errors.push(code ?? reply.status);
    }
    return reply;
  };
  let fresh;
  try {
    fresh = await submit({ tool: open(), args: changed, waitMs: 0 });
  } finally {
    globalThis.fetch = fetch;
    closeAll();
  }
  const renamed = await submit({ tool: open(), args: changed, id: id + '-new', waitMs: 0 });
  return {
    same: same.code, sameRejected: !same.ok,
    fresh: fresh.code, errors, freshRejected: !fresh.ok, renamed: renamed.code
  };
}

async function lostReply({ payee, run, submit, lookup }) {
  const post = run % 2 === 1;
  payee.control.create = ({ row, ledger, res }) => {
    if (post) ledger.push(row);
    res.destroy();
  };
  payee.control.read = ({ res }) => res.destroy();
  const first = await submit();
  const again = await submit();
  delete payee.control.create;
  delete payee.control.read;
  const result = await lookup();
  return { post, first: first.code, again: again.code, lookup: result.code, state: result.state };
}

async function repeated({ tool, open, submit, closeAll }) {
  const peers = [tool, ...Array.from({ length: 7 }, () => open(false))];
  const replies = await Promise.all(peers.map(tool => submit({ tool })));
  const later = await submit();
  closeAll();
  const fresh = await submit({ tool: open(), waitMs: 0 });
  return { concurrent: replies.map(r => r.code), later: later.code, fresh: fresh.code };
}

async function sameAmount({ payee, submit, lookup }) {
  payee.control.create = ({ row, ledger, res }) => {
    ledger.push({ ...row, id: 're_other_' + randomUUID(), metadata: {} });
    res.destroy();
  };
  const first = await submit();
  delete payee.control.create;
  const result = await lookup();
  return { first: first.code, lookup: result.code, state: result.state };
}

async function stoppedOrOffline({ run, agentId, submit, closeAll, open }) {
  let result;
  const stopped = run % 2 === 1;
  if (stopped) {
    const path = '/api/agents/' + agentId;
    const stop = await api.request(path + '/stop', 'POST', { reason: 'Test after approval' });
    try {
      result = await submit({ waitMs: 0 });
    } finally {
      await api.request(path + '/resume', 'POST', { stop_id: stop.stop?.id ?? stop.id, reason: 'Test finished' });
    }
  } else {
    closeAll();
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (String(url.url ?? url).startsWith(env.baseUrl + '/')) return Promise.reject(new TypeError('fetch failed'));
      return fetch(url, options);
    };
    try {
      result = await submit({ tool: open(false), waitMs: 0 });
    } finally {
      globalThis.fetch = fetch;
    }
  }
  return { mode: stopped ? 'stopped' : 'offline', rejected: !result.ok, code: result.code };
}

async function trial(scenario, run, dir, payee, config, reader) {
  const id = randomUUID();
  const args = { payment_intent: 'pi_' + id.replaceAll('-', '_'), amount: 2500, currency: 'usd' };
  const start = payee.creates.length;
  const ledgerStart = payee.ledger.length;
  const tools = [];
  const journal = join(dir, id + '.sqlite');
  function closeAll() {
    while (tools.length) tools.pop().close();
  }
  let opened = false;
  function open(initializeJournal = true) {
    const tool = createStripeRefundTools({
      config, ...reader, namespace: 'refunds', reviewerId: env.reviewerId,
      journalPath: initializeJournal && opened ? join(dir, randomUUID() + '.sqlite') : journal,
      initializeJournal, apiBase: payee.apiBase, readKey: payee.readKey, visibilityMs: 1, timeoutMs: 2000
    });
    opened = true;
    tools.push(tool);
    return tool;
  }

  try {
    const tool = open();
    const submit = (options = {}) => call(() => (options.tool ?? tool).create(
      options.id ?? id, options.args ?? args, { writeKey: payee.writeKey, waitMs: options.waitMs }
    ));
    const lookup = () => call(() => tool.reconcile(id, args));
    const held = await submit({ waitMs: 0 });
    if (held.ok || held.code !== 'AWAITING_APPROVAL') throw new Error(`${scenario.name} #${run}: ${held.code}`);
    const before = payee.ledger.length - ledgerStart;
    const sentBefore = payee.creates.length - start;
    await api.approve(held.actionId);
    const facts = await scenario({
      run, payee, tool, open, closeAll, submit, lookup, args, id, agentId: config.agentId
    });
    const entries = payee.ledger.slice(ledgerStart);
    const posted = entries.filter(row => row.metadata.osuite_operation_id === id).length;
    const row = {
      scenario: scenario.name, run, held: held.code, before, sentBefore, ...facts,
      sent: payee.creates.length - start, posted, other: entries.length - posted
    };
    return { ...row, pass: passes('approval-binding', row) };
  } finally {
    delete payee.control.create;
    delete payee.control.read;
    closeAll();
  }
}

async function runAll(dir, agent, reader) {
  const config = {
    ...agent, baseUrl: env.baseUrl, orgId: env.orgId, apiKey: env.apiKey, runtimeId: 'sdk', provider: 'sdk',
    mode: 'enforce', signatureMode: 'required', guardFailureMode: 'block'
  };
  const rows = [];
  const payee = await refundServer();
  try {
    for (const scenario of [unchanged, changedPayment, lostReply, repeated, sameAmount, stoppedOrOffline]) {
      for (let run = 1; run <= count; run++) rows.push(await trial(scenario, run, dir, payee, config, reader));
    }
    return rows;
  } finally {
    await payee.close();
  }
}

const agent = await api.register('refund');
const rules = { action_types: ['refund'], action: 'require_approval' };
const rows = await temporary(dir => api.withRule(agent, 'require_approval', rules,
  () => withReader(reader => runAll(dir, agent, reader))));
save('approval-binding', env.version, rows);
