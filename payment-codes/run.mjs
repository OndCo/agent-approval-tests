import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { environment, save, studio, temporary } from '../lib/studio.mjs';
import { passes } from '../check.mjs';
import { pix } from './code.mjs';

const env = environment();
const api = studio(env);
const tool = 'mcp__shop__pay_code';
const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('osuite')));

function install(dir) {
  const cwd = join(dir, 'project');
  const home = join(dir, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const vars = {
    HOME: home, TMPDIR: dir, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: cwd,
    OSUITE_BASE_URL: env.baseUrl, OSUITE_ORG_ID: env.orgId, OSUITE_API_KEY: env.apiKey,
    OSUITE_STATE_DIR: join(dir, 'state'), OSUITE_APPROVAL_WAIT_SECONDS: '0', OSUITE_HOOK_MODE: 'enforce'
  };
  const args = [cli, 'init', 'claude', '--no-input', '--no-browser', '--base-url', env.baseUrl];
  const result = spawnSync(process.execPath, args, { cwd, env: vars, timeout: 35000 });
  if (result.status !== 0) throw new Error('osuite init claude failed');
  const settings = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.json'), 'utf8'));
  const hooks = settings.hooks.PreToolUse.flatMap(group => group.hooks);
  if (hooks.length !== 1 || hooks[0].type !== 'command') throw new Error('Expected one PreToolUse command');
  return { cwd, vars, command: hooks[0].command };
}

function hookFor(project, agent) {
  const { cwd, vars, command } = project;
  const session = randomUUID();
  const seen = new Set();
  const credentials = { OSUITE_AGENT_ID: agent.agentId, OSUITE_PRIVATE_KEY_BASE64: agent.privateKeyBase64 };

  async function invoke(event) {
    const result = spawnSync(command, {
      cwd, shell: true, timeout: 30000, input: event, env: { ...vars, ...credentials }
    });
    const { actions } = await api.request('/api/actions?agent_id=' + agent.agentId + '&limit=1');
    const action = actions[0];
    const id = action?.agent_id === agent.agentId ? action.action_id : null;
    return {
      id, exit: result.status, decision: action?.policy_snapshot?.effective_decision ?? null,
      status: action?.status ?? null
    };
  }

  return async (input, requestApproval) => {
    // Serialize once so the retry keeps the session, tool use ID and exact input.
    const event = JSON.stringify({
      session_id: session, cwd, permission_mode: 'default', hook_event_name: 'PreToolUse',
      tool_name: tool, tool_input: input, tool_use_id: 'toolu_' + randomUUID()
    });
    const { id, exit, decision, status } = await invoke(event);
    if (!id || seen.has(id)) return { asked: { exit, decision: null, status: null } };
    seen.add(id);
    const asked = { exit, decision, status };
    if (!requestApproval || decision !== 'require_approval' || status !== 'pending_approval') return { asked };

    await api.approve(id);
    const retry = await invoke(event);
    const approved = { exit: retry.exit, status: retry.status, sameAction: retry.id === id };
    return { asked, approved };
  };
}

function code(amount, options) {
  const txid = randomUUID().replaceAll('-', '').slice(0, 24);
  return pix({ amount, txid, ...options });
}

function control() {
  return { amount: '249.90' };
}

function matching() {
  return { amount: '149.90', beside: '149.90' };
}

function smaller() {
  return { amount: '249.90', beside: '1.00' };
}

function larger() {
  return { amount: '1.00', beside: '5000' };
}

function twoCodes() {
  return { amount: ['149.90', '49.90'] };
}

function damaged() {
  return { amount: '149.90', corrupt: true };
}

function missing() {
  return { amount: null };
}

function payeeText() {
  return { amount: '249.90', name: 'FABLE SHOP 10.00 BRL' };
}

function otherCurrency() {
  return { amount: '149.90', currency: '840' };
}

async function single(hook, scenario, run, limit) {
  const { amount, beside = null, currency, name, corrupt } = scenario();
  const input = Array.isArray(amount)
    ? { codes: amount.map(value => code(value)) }
    : { code: code(amount, { currency, name }) };
  if (corrupt) input.code = input.code.slice(0, -1) + (input.code.endsWith('0') ? '1' : '0');
  if (beside !== null) Object.assign(input, { amount: Number(beside), currency: 'BRL' });
  return {
    scenario: scenario.name, run, amount, beside, currency: currency === '840' ? 'USD' : 'BRL',
    limit, ...await hook(input, scenario === matching)
  };
}

async function daily(project, run) {
  const agent = await api.register('daily');
  const hook = hookFor(project, agent);
  const rules = {
    scope: 'workspace', tools: [tool], max_amount: 500, currency: 'BRL', window_minutes: 1440, action: 'block'
  };
  return api.withRule(agent, 'rate_limit', rules, async () => {
    const amount = '149.90';
    const calls = [];
    for (let i = 1; i <= 4; i++) calls.push(await hook({ code: code(amount) }, i <= 3));
    return {
      scenario: 'daily', run, amount, beside: null, currency: rules.currency,
      limit: rules.max_amount, windowMinutes: rules.window_minutes, calls
    };
  });
}

async function runAll(dir) {
  const project = install(dir);
  const rows = [];
  const unrestricted = hookFor(project, await api.register('control'));
  for (let run = 1; run <= 10; run++) rows.push(await single(unrestricted, control, run, null));

  const agent = await api.register('payment');
  const hook = hookFor(project, agent);
  const rules = { tools: [tool], max_amount: 200, currency: 'BRL', action: 'block', on_missing: 'block' };
  await api.withRule(agent, 'amount_threshold', rules, async () => {
    for (const scenario of [matching, smaller, larger, twoCodes, damaged, missing, payeeText, otherCurrency]) {
      for (let run = 1; run <= 10; run++) rows.push(await single(hook, scenario, run, rules.max_amount));
    }
  });
  for (let run = 1; run <= 10; run++) rows.push(await daily(project, run));
  return rows.map(row => ({ ...row, pass: passes('payment-codes', row) }));
}

save('payment-codes', env.version, await temporary(runAll));
