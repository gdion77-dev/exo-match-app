import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { account, webhook } from '../netlify/lib/handlers.mjs';
import { settings } from '../netlify/lib/runtime.mjs';
import { BillingError } from '../netlify/lib/billing.mjs';

const origin = 'https://preview.example.org';
const merchant = randomUUID();
const demo = {
  VIVA_ENV: 'demo', BILLING_ORIGIN: origin, BILLING_FIREBASE_PROJECT_ID: 'isolated-demo',
  BILLING_DATABASE_ID: '(default)', BILLING_FIREBASE_CREDENTIALS: 'mock-credentials',
  VIVA_MERCHANT_ID: merchant, VIVA_SOURCE_CODE: '1234', VIVA_CLIENT_ID: 'test-client',
  VIVA_API_KEY: 'mock-api-key', VIVA_CLIENT_SECRET: 'mock-secret',
  VIVA_RENEWALS_ENABLED: 'true',
};
const live = { ...demo, VIVA_ENV: 'live', VIVA_LIVE_ENABLED: 'true',
  VIVA_SOURCE_CODE: '3123', BILLING_FIREBASE_CREDENTIALS: JSON.stringify({
    type: 'service_account', project_id: 'exomatch-pro', private_key: 'mock-credentials',
    client_email: 'exomatch-billing@exomatch-pro.iam.gserviceaccount.com',
  }),
  BILLING_ORIGIN: 'https://match.exosuite.gr', BILLING_FIREBASE_PROJECT_ID: 'exomatch-pro' };
const preview = { ip: '20.50.240.57', deploy: { context: 'deploy-preview', published: false } };
const published = { deploy: { context: 'production', published: true } };
const user = { uid: 'owner', email_verified: true, email: 'account@example.org' };
const checkout = { action: 'checkout', plan: 'BASIC', consentVersion: 'monthly-v1', consent: true };
const confirmation = { action: 'confirm', orderCode: '9876543210123457', transactionId: randomUUID() };
const event = { EventTypeId: 1796, EventData: {
  MerchantId: merchant, SourceCode: '1234', MerchantTrns: randomUUID(),
  TransactionId: confirmation.transactionId, OrderCode: confirmation.orderCode,
} };

// Inject both the Firebase verifier and the billing domain. Requests never leave this process.
function fixture({ env = demo, context = preview, identity = user } = {}) {
  const calls = [];
  const challenges = [];
  const billing = Object.fromEntries(['checkout', 'status', 'settle', 'cancel', 'reversal'].map(name =>
    [name, async (...args) => { calls.push([name, ...args]); return { canCheckout: true }; }]));
  const open = async () => ({
    billing,
    async verify(token) {
      if (token !== 'mock-token') throw new Error('Rejected token ' + token);
      return identity;
    },
  });
  async function send(input, { hook = false, method = 'POST', host = origin, headers } = {}) {
    const path = hook ? 'viva-webhook' : 'billing';
    const request = new Request(host + '/.netlify/functions/' + path, {
      method,
      headers: { 'content-type': 'application/json; charset=utf-8',
        ...(!hook && { authorization: 'Bearer mock-token', origin: host }), ...headers },
      body: method === 'GET' ? undefined : typeof input === 'string' ? input : JSON.stringify(input),
    });
    const response = await (hook ? webhook : account)(request, context, env, open, async config => {
      challenges.push(config.environment);
      return 'mock-challenge';
    });
    assert.match(response.headers.get('cache-control'), /no-store/);
    const raw = await response.text();
    assert.doesNotMatch(raw, /mock-(secret|api-key|credentials|token)|rejected-token|customer-data/);
    return { status: response.status, data: JSON.parse(raw) };
  }
  return { calls, billing, send, challenges };
}

test('live mode requires explicit opt-in, the published production deploy, canonical host and matching project', () => {
  assert.equal(settings(demo, preview).environment, 'demo');
  assert.equal(settings(live, published).environment, 'live');
  for (const context of [preview, undefined, { deploy: { context: 'production', published: false } },
    { deploy: { context: 'branch-deploy', published: true } }]) {
    assert.throws(() => settings(live, context));
  }
  for (const patch of [{ VIVA_LIVE_ENABLED: 'false' }, { BILLING_ORIGIN: origin },
    { BILLING_FIREBASE_PROJECT_ID: 'isolated-demo' }, { BILLING_DATABASE_ID: '' }, { VIVA_CLIENT_ID: '' }, { VIVA_CLIENT_SECRET: '' },
    { VIVA_API_KEY: '' }, { VIVA_SOURCE_CODE: 'Default' }]) {
    assert.throws(() => settings({ ...live, ...patch }, published));
  }
  for (const patch of [{ BILLING_ORIGIN: live.BILLING_ORIGIN },
    { BILLING_FIREBASE_PROJECT_ID: live.BILLING_FIREBASE_PROJECT_ID },
    { BILLING_ORIGIN: 'http://preview.example.org' }, { VIVA_ENV: 'unknown' }]) {
    assert.throws(() => settings({ ...demo, ...patch }, preview));
  }
});

test('default configuration is inactive and pausing renewals keeps cancellation available', async () => {
  const off = fixture({ env: {} });
  const result = await off.send({ action: 'status' });
  assert.equal(result.data.environment, 'off');
  assert.equal(result.data.canCheckout, false);
  assert.equal((await off.send(checkout)).status, 503);
  assert.equal((await off.send(event, { hook: true })).status, 404);
  assert.deepEqual(off.calls, []);
  const paused = fixture({ env: { ...demo, VIVA_RENEWALS_ENABLED: 'false' } });
  assert.equal((await paused.send({ action: 'status' })).data.canCheckout, false);
  assert.equal((await paused.send(checkout)).status, 503);
  assert.equal((await paused.send({ action: 'cancel' })).status, 200);
  assert.deepEqual(paused.calls, [['status', user.uid], ['cancel', user.uid]]);
});

test('invalid methods, content, origins, credentials or email verification cannot reach billing', async () => {
  const f = fixture();
  for (const [options, status] of [
    [{ method: 'GET' }, 405], [{ headers: { 'content-type': 'text/plain' } }, 400],
    [{ host: 'https://other.example.org' }, 403], [{ headers: { origin: 'https://other.example.org' } }, 403],
    [{ headers: { origin: 'null' } }, 403],
    [{ headers: { authorization: '' } }, 401], [{ headers: { authorization: 'Bearer rejected-token' } }, 401],
  ]) assert.equal((await f.send(checkout, options)).status, status);
  for (const input of ['{"customer-data"', [], 'null', { action: 'charge' }, { action: 'confirm' },
    { action: 'checkout', padding: 'x'.repeat(2048) }]) assert.equal((await f.send(input)).status, 400);
  assert.deepEqual(f.calls, []);
  for (const identity of [null, { ...user, email_verified: false }, { ...user, email_verified: 'true' },
    { ...user, email: '' }, { ...user, uid: '' }]) {
    const blocked = fixture({ identity });
    assert.equal((await blocked.send(checkout)).status, 403);
    assert.deepEqual(blocked.calls, []);
  }
});

test('only the verified UID controls account actions and the browser cannot confirm a payment by assertion', async () => {
  const f = fixture();
  await f.send({ action: 'status', uid: 'foreign' });
  await f.send({ ...confirmation, uid: 'foreign', paid: true, plan: 'PRO' });
  await f.send({ action: 'cancel', uid: 'foreign' });
  await f.send(checkout);
  assert.deepEqual(f.calls, [
    ['status', user.uid],
    ['settle', { uid: user.uid, transactionId: confirmation.transactionId, orderCode: confirmation.orderCode }],
    ['status', user.uid], ['cancel', user.uid], ['checkout', user.uid, checkout],
  ]);
});

test('the challenge key is available only in the explicit registration window on the configured origin', async () => {
  const get = { hook: true, method: 'GET' };
  const closed = await fixture().send(null, get);
  assert.equal(closed.status, 405);
  assert.ok(!JSON.stringify(closed).includes('mock-challenge'));
  const setup = fixture({ env: { ...demo, VIVA_WEBHOOK_SETUP: 'true' } });
  assert.deepEqual(await setup.send(null, get), { status: 200, data: { Key: 'mock-challenge' } });
  const foreign = await setup.send(null, { ...get, host: 'https://other.example.org' });
  assert.equal(foreign.status, 404);
  assert.ok(!JSON.stringify(foreign).includes('mock-challenge'));
  assert.deepEqual(setup.calls, []);
  assert.deepEqual(setup.challenges, ['demo']);
});

test('webhook access trusts only Netlify client IPs in the correct Viva environment', async () => {
  const env = { ...live, VIVA_WEBHOOK_SETUP:'true', VIVA_RENEWALS_ENABLED:'false' };
  const host = live.BILLING_ORIGIN;
  for (const ip of ['51.138.37.238','40.127.253.112','40.127.253.127','51.105.129.207','20.54.89.16','4.223.76.50','51.12.157.15','::ffff:51.12.157.0']) {
    const f = fixture({env, context: {...published, ip}});
    assert.equal((await f.send(null, {hook:true, method:'GET', host})).status, 200);
    assert.deepEqual(f.challenges, ['live']);
  }
  for (const ip of [undefined, '', 'not-an-ip','192.0.2.2','40.127.253.111','40.127.253.128','51.105.129.208','51.12.157.16',preview.ip]) {
    const f = fixture({env, context: {...published, ip}});
    const headers = {'x-forwarded-for':'20.54.89.16', 'x-nf-client-connection-ip':'20.54.89.16'};
    assert.equal((await f.send(null, {hook:true, method:'GET',host,headers})).status, 403);
    assert.equal((await f.send(event, {hook:true, host,headers})).status, 403);
    assert.deepEqual([f.challenges, f.calls], [[], []]);
  }
});

test('notifications from the same merchant for unrelated apps are acknowledged without touching billing', async () => {
  const f = fixture();
  for (const EventTypeId of [1796,1797]) {
    for (const SourceCode of ['Default','1235', 5678]) {
      const result = await f.send({EventTypeId, EventData:{ ...event.EventData, SourceCode }}, {hook:true});
      assert.equal(result.status, 200);
    }
  }
  assert.deepEqual(f.calls, []);
});

test('webhooks reject wrong merchants and malformed sources, ignore failed transactions and verify identifiers', async () => {
  const f = fixture();
  const post = input => f.send(input, { hook: true });
  for (const patch of [{ MerchantId: randomUUID() }, { SourceCode: null }, { SourceCode: ['1234'] }, { MerchantId: null }]) {
    assert.equal((await post({ ...event, EventData: { ...event.EventData, ...patch } })).status, 403);
  }
  assert.equal((await post({ ...event, EventTypeId: 1798 })).status, 200);
  assert.equal((await post('{"customer-data"')).status, 400);
  assert.deepEqual(f.calls, []);
  assert.equal((await post({ ...event, EventData: { ...event.EventData, Amount: 0, StatusId: 'F' } })).status, 200);
  assert.equal((await post({ EventTypeId: 1797, EventData: { ...event.EventData, TransactionId: randomUUID(), ParentId: confirmation.transactionId } })).status, 200);
  assert.deepEqual(f.calls, [
    ['settle', { transactionId: confirmation.transactionId, reference: event.EventData.MerchantTrns }],
    ['reversal', confirmation.transactionId],
  ]);
});

test('unverified or unavailable settlement never produces a success response or leaks errors', async () => {
  const f = fixture();
  for (const [error, status, code] of [
    [new BillingError('pending', 409), 409, 'pending'],
    [new Error('customer-data mock-credentials mock-secret mock-api-key'), 503, 'unavailable'],
  ]) {
    f.billing.settle = async () => { throw error; };
    for (const [input, hook] of [[event, true], [confirmation, false]]) {
      assert.deepEqual(await f.send(input, { hook }), { status, data: { error: code } });
    }
  }
  assert.deepEqual(f.calls, []);
});

test('live configuration rejects Booking, wrong database and unrelated service accounts before any challenge', async () => {
  const credential = JSON.parse(live.BILLING_FIREBASE_CREDENTIALS);
  for (const patch of [
    { VIVA_SOURCE_CODE: '2901' }, { VIVA_SOURCE_CODE: '9999' }, { BILLING_DATABASE_ID: 'other' },
    { BILLING_FIREBASE_CREDENTIALS: '{"private":"mock-secret' },
    ...[{ client_email: 'other@example.invalid' }, { type:'other' }, { project_id:'other' }, { private_key:'' }]
      .map(value => ({ BILLING_FIREBASE_CREDENTIALS: JSON.stringify({ ...credential, ...value }) })),
  ]) {
    const f = fixture({ env: { ...live, VIVA_WEBHOOK_SETUP:'true', ...patch },
      context: { ...published, ip:'20.54.89.16' } });
    assert.equal((await f.send(null, { hook:true, method:'GET', host:live.BILLING_ORIGIN })).status,503);
    assert.deepEqual([f.challenges, f.calls], [[], []]);
  }
});

test('setup overrides checkout and scheduled renewals even with both switches set, while cancellation remains available', async () => {
  const env = { ...live, VIVA_RENEWALS_ENABLED:'true', VIVA_WEBHOOK_SETUP:'true' };
  const host = live.BILLING_ORIGIN;
  assert.equal(settings(env, published).renewals,false);
  const f = fixture({ env, context:{ ...published, ip:'20.54.89.16' } });
  assert.equal((await f.send(checkout, {host})).status,503);
  assert.equal((await f.send({action:'cancel'}, {host})).status,200);
  assert.equal((await f.send(null, {host, hook:true, method:'GET'})).status,200);
  assert.deepEqual(f.calls, [['cancel',user.uid]]);
  const closed = { ...env, VIVA_RENEWALS_ENABLED:'false', VIVA_WEBHOOK_SETUP:'false' };
  assert.equal(settings(closed, published).renewals,false);
  const after = fixture({env:closed, context:{...published, ip:'20.54.89.16'}});
  assert.equal((await after.send(null, {host, hook:true, method:'GET'})).status,405);
  assert.deepEqual(after.challenges,[]);
});

test('both event types accept source 3123 and acknowledge 2901 without invoking billing', async () => {
  const f = fixture({env:{...live,VIVA_RENEWALS_ENABLED:'false'},context:{...published,ip:'20.54.89.16'}});
  const parent = randomUUID();
  for(const source of ['2901',2901,'3123',3123]) {
    const before = f.calls.length;
    for(const kind of [1796,1797]) {
      const data={...event.EventData,SourceCode:source,ParentId:kind===1797?parent:null,
        MerchantTrns:kind===1797?null:event.EventData.MerchantTrns,StatusId:'F'};
      const reply=await f.send({EventTypeId:kind, EventData:data},{hook:true,host:live.BILLING_ORIGIN});
      assert.equal(reply.status,200);
    }
    assert.deepEqual(f.calls.slice(before), String(source)==='2901'?[]:[
      ['settle',{transactionId:event.EventData.TransactionId,reference:event.EventData.MerchantTrns}],
      ['reversal',parent]]);
  }
});

test('Default refund routes by separate parent and exact long order code, never by MerchantTrns', async () => {
  const f=fixture({env:{...live,VIVA_RENEWALS_ENABLED:'false'},context:{...published,ip:'20.54.89.16'}});
  const parent=randomUUID();
  const refund={EventTypeId:1797,EventData:{...event.EventData, SourceCode:'Default',ParentId:parent,
    StatusId:'F',TransactionTypeId:7,MerchantTrns:null,Amount:-19.90}};
  const raw=JSON.stringify(refund).replace('"'+confirmation.orderCode+'"', confirmation.orderCode);
  assert.equal((await f.send(raw,{hook:true,host:live.BILLING_ORIGIN})).status,200);
  assert.deepEqual(f.calls,[['reversal',parent,{defaultSource:true,orderCode:confirmation.orderCode}]]);
});

test('an invalid or self-referential reversal is rejected before a lookup',async()=>{
  const f=fixture();
  for(const parent of [undefined, 'not-an-id', event.EventData.TransactionId, event.EventData.TransactionId.toUpperCase()]){
    const reply=await f.send({EventTypeId:1797,EventData:{...event.EventData, ParentId:parent}},{hook:true});
    assert.equal(reply.status,400);
  }
  assert.deepEqual(f.calls,[]);
});

test('live payments require an explicit end to setup, even when the renewal flag is true', async () => {
  for (const flag of [undefined, '', 'FALSE', ' true ', '1', 'true', 'false']) {
    const env = { ...live, VIVA_RENEWALS_ENABLED: 'true', VIVA_WEBHOOK_SETUP: flag };
    const f = fixture({ env, context: published });
    const permitted = flag === 'false';
    assert.equal(settings(env, published).renewals, permitted);
    assert.equal((await f.send(checkout, { host: live.BILLING_ORIGIN })).status, permitted ? 200 : 503);
    assert.equal(f.calls.length, permitted ? 1 : 0);
  }
});
