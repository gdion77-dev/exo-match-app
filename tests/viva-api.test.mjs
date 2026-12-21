import test from 'node:test';
import assert from 'node:assert/strict';
import { createViva, parseVivaJson, retrieveWebhookKey } from '../netlify/lib/viva.mjs';

const config = {
  environment: 'demo', sourceCode: '0123',
  clientId: 'demo-client', clientSecret: 'mock-oauth',
  merchantId: '12345678-2222-4333-8444-888888888888', apiKey: 'mock-basic',
};
const oauth = { access_token: 'mock.token', token_type: 'Bearer', expires_in: 3600 };
const initialTransactionId = '12345678-abcd-4333-8444-123456789abc';
const renewalId = '12345678-abcd-4333-8444-123456789def';
const orderCode = '9940000000000001';
const payment = { amountCents: 1990, reference: 'order-1', description: 'ExoMatch Basic' };
const initial = {
  amount: 19.90, orderCode, currencyCode: 978, merchantTrns: payment.reference,
  statusId: 'F', transactionTypeId: 5, recurringSupport: true, insDate: '2026-01-30T12:34:56.73+02:00',
};
const charge = {
  Amount: 19.90, StatusId: 'F', CurrencyCode: '978', TransactionId: renewalId, ErrorCode: 0, Success: true,
};

function fixture(responses, overrides = {}) {
  const calls = [];
  const viva = createViva({
    ...config, ...overrides, fetchImpl: async (url, opts) => {
      calls.push({ url, ...opts });
      const value = responses.shift();
      if (value instanceof Error) throw value;
      if (value instanceof Response) return value;
      return new Response(typeof value === 'string' ? value : JSON.stringify(value));
    },
  });
  return { viva, calls };
}

test('Smart Checkout uses OAuth and exact euro cents with recurring enabled and no installments', async () => {
  const { viva, calls } = fixture([oauth, '{"orderCode":9940000000000001}']);
  assert.deepEqual(await viva.createOrder(payment), {
    orderCode, checkoutUrl: 'https://demo.vivapayments.com/web/checkout?ref=' + orderCode,
  });
  const [auth, create] = calls;
  assert.equal(auth.url, 'https://demo-accounts.vivapayments.com/connect/token');
  assert.equal(auth.headers.Authorization, 'Basic ' + Buffer.from('demo-client:mock-oauth').toString('base64'));
  assert.equal(auth.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(auth.body, 'grant_type=client_credentials');
  assert.equal(create.url, 'https://demo-api.vivapayments.com/checkout/v2/orders');
  assert.equal(create.headers.Authorization, 'Bearer mock.token');
  assert.deepEqual(JSON.parse(create.body), {
    amount: 1990, merchantTrns: 'order-1', customerTrns: 'ExoMatch Basic', sourceCode: '0123',
    currencyCode: 978, customer: { requestLang: 'el-GR' }, paymentTimeout: 1800,
    allowRecurring: true, preauth: false, disableExactAmount: false,
  });
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('webhook parser preserves 16-digit numeric tokens without rewriting JSON string content', () => {
  const note = 'Literal "OrderCode":9940000000000001 and a backslash \\';
  assert.deepEqual(parseVivaJson('{"EventTypeId":1796,"EventData":{"OrderCode":9940000000000001,"Amount":19.90,"Note":' +
    JSON.stringify(note) + '}}'), { EventTypeId: 1796, EventData: { OrderCode: orderCode, Amount: 19.9, Note: note } });
  for (const raw of ['null', '[]', 'not json', '{9940000000000001:1}', '{"x":01}', ' '.repeat(131073)]) {
    assert.throws(() => parseVivaJson(raw), /VIVA_INVALID_RESPONSE/);
  }
});

test('transaction lookup uses merchant OAuth, preserves IDs and converts major units exactly', async () => {
  const { viva, calls } = fixture([oauth,
    JSON.stringify({ ...initial, cardNumber: 'private' }).replace('"' + orderCode + '"', orderCode),
    { ...initial, amount: '39.9000', currencyCode: '978', parentId: initialTransactionId, sourceCode: '0123' }]);
  assert.deepEqual(await viva.retrieveTransaction(initialTransactionId.toUpperCase()), {
    transactionId: initialTransactionId, orderCode, amountCents: 1990, currencyCode: '978',
    reference: payment.reference, statusId: 'F', transactionTypeId: 5, sourceCode: null,
    insDate: initial.insDate, parentId: null, paid: true, recurring: true,
  });
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].url, 'https://demo-api.vivapayments.com/checkout/v2/transactions/' + initialTransactionId);
  assert.equal(calls[1].headers.Authorization, 'Bearer mock.token');
  const renewal = await viva.retrieveTransaction(renewalId);
  assert.equal(calls.length, 3);
  assert.equal(renewal.amountCents, 3990);
  assert.equal(renewal.parentId, initialTransactionId);
  assert.equal(renewal.sourceCode, '0123');
});

test('only final positive EUR card sales qualify, automatic renewal requires explicit support', async () => {
  const changes = [
    ...['A', 'C', 'E', 'R', 'X', 'M', 'ML', 'MS', 'MW'].map(statusId => ({ statusId })),
    ...[0, 1, 4, 6, 7, 9, 60, 69, 999].map(transactionTypeId => ({ transactionTypeId })),
    { currencyCode: 826 }, { amount: -19.90 }, { amount: 0 },
  ];
  for (const change of changes) {
    const { viva } = fixture([oauth, { ...initial, ...change }]);
    const tx = await viva.retrieveTransaction(initialTransactionId);
    assert.equal(tx.paid, false);
    assert.equal(tx.recurring, false);
  }
  for (const recurringSupport of [false, 'true', undefined]) {
    const { viva } = fixture([oauth, { ...initial, recurringSupport }]);
    const tx = await viva.retrieveTransaction(initialTransactionId);
    assert.equal(tx.paid, true);
    assert.equal(tx.recurring, false);
  }
});

test('malformed provider fields and mismatched transaction/source fail closed', async () => {
  for (const change of [
    { amount: 19.901 }, { amount: null }, { transactionTypeId: '5' }, { transactionId: renewalId },
    { sourceCode: '9999' }, { currencyCode: [978] }, { statusId: undefined }, { insDate: 'today' },
    { merchantTrns: null }, { parentId: 'x' }, { orderCode: '123' }, { orderCode: undefined },
  ]) {
    const { viva } = fixture([oauth, { ...initial, ...change }]);
    await assert.rejects(viva.retrieveTransaction(initialTransactionId), /VIVA_INVALID/);
  }
  const raw = JSON.stringify(initial).replace('19.9', '19.900000000000000001');
  const { viva } = fixture([oauth, raw]);
  await assert.rejects(viva.retrieveTransaction(initialTransactionId), /VIVA_INVALID/);
});

test('recurring POST uses Basic merchant credentials, same source and initial transaction ID', async () => {
  const { viva, calls } = fixture([charge]);
  assert.deepEqual(await viva.chargeRecurring({ ...payment, initialTransactionId }), { transactionId: renewalId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://demo.vivapayments.com/api/transactions/' + initialTransactionId);
  assert.equal(calls[0].headers.Authorization, 'Basic ' + Buffer.from(config.merchantId + ':mock-basic').toString('base64'));
  assert.deepEqual(JSON.parse(calls[0].body), {
    amount: 1990, sourceCode: '0123', merchantTrns: 'order-1', customerTrns: 'ExoMatch Basic', currencyCode: '978',
  });
});

test('no ambiguous recurring response is successful, logged or retried', async () => {
  const responses = [
    ...[{ Success: false }, { StatusId: 'A' }, { ErrorCode: 12 }, { CurrencyCode: '826' }, { Amount: 1990 },
      { TransactionId: initialTransactionId }, { TransactionId: null }, { Amount: 19.899 }]
      .map(change => ({ ...charge, ...change })),
    new Response('private', { status: 500 }), new Error('timeout private'), '{"private":"card',
  ];
  for (const response of responses) {
    const { viva, calls } = fixture([response]);
    await assert.rejects(viva.chargeRecurring({ ...payment, initialTransactionId }),
      err => /^VIVA_[A-Z_]+$/.test(err.message) && !err.cause);
    assert.equal(calls.length, 1);
  }
});

test('invalid inputs never trigger fetch and malformed tokens stop before checkout', async () => {
  for (const bad of [{ environment: 'prod' }, { sourceCode: 'Default' }, { merchantId: '' }, { apiKey: '' }]) {
    assert.throws(() => fixture([], bad), /VIVA_INVALID/);
  }
  const { viva, calls } = fixture([]);
  for (const code of [Number(orderCode), '1234567890123456&foo', '', undefined]) {
    assert.throws(() => viva.checkoutUrl(code), /VIVA_INVALID_ORDER/);
  }
  for (const amountCents of [29, -1, 19.90, '1990', NaN]) {
    await assert.rejects(viva.createOrder({ ...payment, amountCents }), /VIVA_INVALID_PAYMENT/);
  }
  await assert.rejects(viva.retrieveTransaction('../other'), /VIVA_INVALID_ID/);
  assert.equal(calls.length, 0);
  for (const badToken of [{}, { ...oauth, token_type: 'Basic' }, { ...oauth, access_token: 'a\nb' }]) {
    const auth = fixture([badToken]);
    await assert.rejects(auth.viva.createOrder(payment), /VIVA_TOKEN_ERROR/);
    assert.equal(auth.calls.length, 1);
  }
});

test('live origin selection is explicit and consistent across all mocked endpoints', async () => {
  const { viva, calls } = fixture([oauth, { orderCode }, initial, charge], { environment: 'live' });
  assert.equal((await viva.createOrder(payment)).checkoutUrl, 'https://www.vivapayments.com/web/checkout?ref=' + orderCode);
  await viva.retrieveTransaction(initialTransactionId);
  await viva.chargeRecurring({ ...payment, initialTransactionId });
  assert.deepEqual(calls.map(c => new URL(c.url).hostname), [
    'accounts.vivapayments.com', 'api.vivapayments.com', 'api.vivapayments.com', 'www.vivapayments.com',
  ]);
});

test('setup challenge uses only Smart Checkout OAuth and returns the isolated webhook key', async () => {
  const key = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  const calls = [];
  const result = await retrieveWebhookKey({
    environment: 'live', clientId: config.clientId, clientSecret: config.clientSecret,
    fetchImpl: async (url, opts) => {
      calls.push({ url, ...opts });
      return Response.json(calls.length === 1 ? oauth : { key, extra: 'private' });
    },
  });
  assert.equal(result, key);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://accounts.vivapayments.com/connect/token');
  assert.equal(calls[1].url, 'https://api.vivapayments.com/acquiring/v1/webhooks/token');
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].body, undefined);
  assert.equal(calls[1].redirect, 'error');
  assert.equal(calls[1].headers.Authorization, 'Bearer mock.token');
  const { viva, calls: demoCalls } = fixture([oauth, { key }]);
  assert.deepEqual(demoCalls, []);
  assert.equal(await viva.retrieveWebhookKey(), key);
  assert.equal(demoCalls[1].url, 'https://demo-api.vivapayments.com/acquiring/v1/webhooks/token');
});

test('setup errors never reveal credentials or fall back to the legacy merchant endpoint', async () => {
  const secret = 'private'.repeat(6);
  for (const response of [{}, { key: null }, { key: 12 }, { key: 'short' }, { key: secret },
    { key: secret + '\n' }, { key: secret + 'token' }, new Response(secret, { status: 401 }),
    new Error(secret), '{"private":']) {
    const { viva, calls } = fixture([{ ...oauth, access_token: secret + 'token' }, response],
      { clientSecret: secret });
    await assert.rejects(viva.retrieveWebhookKey(), err => /^VIVA_[A-Z_]+$/.test(err.message) && !err.cause);
    assert.equal(calls.length, 2);
  }
});
