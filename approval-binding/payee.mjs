import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

// Refund fields in Stripe's OpenAPI definition (2026-09-30.endive). The reader must
// never depend on a field that only this server returns.
const refundFields = new Set(['amount', 'balance_transaction', 'charge', 'created', 'currency', 'customer',
  'customer_account', 'description', 'destination_details', 'failure_balance_transaction', 'failure_reason', 'id',
  'instructions_email', 'metadata', 'next_action', 'object', 'payment_intent', 'payment_method', 'pending_reason',
  'presentment_details', 'reason', 'receipt_number', 'source_transfer_reversal', 'status', 'transfer_reversal']);

// Loopback only. A scenario can change the ledger independently of the reply.
export async function refundServer({ readKey = randomUUID(), writeKey = randomUUID() } = {}) {
  const ledger = [], wire = [], creates = [];
  const control = { id: 'test', pageSize: 100 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const post = req.method === 'POST';
    const idempotency = req.headers['idempotency-key'];
    const request_id = !post && control.omitRequestId ? null : 'req_' + randomUUID().replaceAll('-', '');
    if (request_id) res.setHeader('Request-Id', request_id);
    wire.push({
      id: control.id, request_id, method: req.method, path: req.url, has_idempotency_key: Boolean(idempotency)
    });
    const send = (value, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== 'Bearer ' + (post ? writeKey : readKey)) return send({ error: {} }, 403);
    if (url.pathname !== '/v1/refunds' || !['GET', 'POST'].includes(req.method)) return send({ error: {} }, 404);
    if (post) {
      let raw = '';
      for await (const part of req) raw += part;
      const form = new URLSearchParams(raw);
      const metadata = {};
      for (const [key, value] of form) {
        const match = /^metadata\[([a-z_]+)\]$/.exec(key);
        if (match) metadata[match[1]] = value;
      }
      creates.push({ idempotency, form: Object.fromEntries(form) });
      if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')
          || !metadata.osuite_operation_id || metadata.osuite_operation_id !== idempotency
          || !(form.has('payment_intent') !== form.has('charge'))) return send({ error: {} }, 400);
      const row = { id: 're_' + (ledger.length + 1), object: 'refund',
        payment_intent: form.get('payment_intent'), charge: form.get('charge') || 'ch_original',
        amount: Number(form.get('amount')), currency: 'usd', status: 'succeeded', metadata };
      if (control.create) return control.create({ row, ledger, res, send });
      ledger.push(row);
      return send(row);
    }
    const filter = url.searchParams.has('payment_intent') ? 'payment_intent' : 'charge';
    const matches = ledger.filter(row => row[filter] === url.searchParams.get(filter)).reverse();
    const after = url.searchParams.get('starting_after');
    const start = after ? matches.findIndex(r => r.id === after) + 1 : 0;
    if (after && !start) return send({ error: {} }, 400);
    const count = Math.min(Number(url.searchParams.get('limit') || 10), control.pageSize);
    const expand = url.searchParams.getAll('expand[]').includes('data.charge');
    const data = matches.slice(start, start + count).map(row => {
      const extra = Object.keys(row).filter(key => !refundFields.has(key));
      if (extra.length) throw new Error('Unexpected refund fields: ' + extra.join(', '));
      return expand && row.charge ? { ...row, charge: { id: row.charge, object: 'charge', livemode: false } } : row;
    });
    const page = { object: 'list', url: url.pathname, data,
      has_more: start + count < matches.length };
    if (control.read) return control.read({ page, res, send, start });
    send(page);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { apiBase: 'http://127.0.0.1:' + server.address().port, readKey, writeKey, control, ledger, creates, wire,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
