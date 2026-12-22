import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { checkedIdentity, commitProject, createProject, resolvePlan } from '../netlify/lib/projects.mjs';
import { projectsHandler } from '../netlify/lib/project-handler.mjs';

const origin = 'https://match.exosuite.gr';
const user = { uid: 'synthetic', email: 'account@example.test', email_verified: true };
const account = { email: user.email, emailVerified: true, disabled: false };
const body = { requestId: randomUUID(), fullName: 'Synthetic', afm: '', ocwNumber: '' };
const at = Date.UTC(2026, 11, 22);
const denied = e => e.message === 'subscription' && e.status === 403;
const plan = ({ grant, legacy = [], paid } = {}, owner = user) => resolvePlan(owner, { grant, legacy, paid }, at);

test('current server grants and verified exceptions preserve access without a browser-supplied role', () => {
  for (const email of ['info@bizboost.gr', 'gdion77@gmail.com']) {
    assert.equal(plan({}, { ...user, email }), 'PRO');
    assert.throws(() => checkedIdentity({ ...user, email, email_verified: false }), /unauthorized/);
  }
  assert.equal(plan({ grant: { status: 'active' } }), 'PRO');
  assert.throws(() => plan({ grant: { status: 'inactive' } }), denied);
  assert.throws(() => plan({ grant: { status: 'active', expiresAt: at } }), denied);
  assert.throws(() => plan({}, { ...user, role: 'admin', plan: 'PRO' }), denied);
});

test('legacy eligibility honors supported states, period bounds and the best eligible legacy plan', () => {
  for (const status of ['tracking', 'trialing', 'active']) {
    const legacy = [{ status, role: 'basic' }];
    assert.equal(plan({ legacy }), 'BASIC');
    assert.equal(plan({ legacy: [...legacy, { status, role: 'pro' }] }), 'PRO');
    assert.equal(plan({ legacy: [{ ...legacy[0], current_period_end: at / 1000 + 1 }] }), 'BASIC');
  }
  for (const invalid of [{ status: 'expired' }, { current_period_end: at / 1000 },
    { current_period_end: { toMillis: () => at - 1 } }, { current_period_start: at + 1 },
    { current_period_end: 'bad' }, { status: 'trialing', trial_end: at }, { ended_at: new Date(at).toISOString() }]) {
    assert.throws(() => plan({ legacy: [{ status: 'active', role: 'PRO', ...invalid }] }), denied);
  }
});

test('only an unexpired paid live term for this UID qualifies independently of auto-renewal', () => {
  const sub = { uid: user.uid, plan: 'BASIC', until: at + 1, autoRenew: false };
  assert.equal(plan({ paid: sub }), 'BASIC');
  assert.equal(plan({ paid: { ...sub, plan: 'PRO', review: true } }), 'PRO');
  for (const change of [{ uid: 'other' }, { plan: 'invalid' }, { until: String(at + 1) },
    { until: at }, { until: at - 1, autoRenew: true }, { until: null, pendingRenewal: true }]) {
    assert.throws(() => plan({ paid: { ...sub, ...change } }), denied);
  }
});

test('invalid input, caller-supplied identity, plan, counts and timestamps never start a transaction', async () => {
  const db = {};
  for (const change of [{ id: randomUUID() }, { ownerUid: 'other' }, { count: 0 }, { month: '2000-01' },
    { role: 'admin' }, { plan: 'PRO' }, { createdAt: at }, { listA: [] }, { requestId: 'bad' },
    { fullName: ' ' }, { fullName: 'A'.repeat(200) }, { fullName: 'A\nB' },
    { afm: '123' }, { afm: [] }, { ocwNumber: '1'.repeat(50) }]) {
    await assert.rejects(createProject({ db, user, body: { ...body, ...change } }), /invalid/);
  }
  for (const change of [{ uid: 'a/b' }, { email_verified: false }, { email: '' }, { uid: '__bad__' }]) {
    await assert.rejects(createProject({ db, user: { ...user, ...change }, body }), /unauthorized/);
  }
});

const request = ({ url = origin, method = 'POST', raw = JSON.stringify(body), headers = {} } = {}) =>
  new Request(url + '/.netlify/functions/projects', { method,
    headers: { origin, authorization: 'Bearer fixture', 'content-type': 'application/json', ...headers },
    body: method === 'POST' ? raw : undefined });
const check = async (res, code, error) => {
  assert.equal(res.status, code);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await res.json(), { error });
};

test('the endpoint blocks cross-origin, unsigned, malformed and oversized requests before opening Firebase', async () => {
  let opened = 0;
  const call = params => projectsHandler(request(params), {}, {}, () => { opened++; });
  await check(await call({ method: 'GET' }), 405, 'invalid');
  await check(await call({ url: 'https://other.invalid' }), 403, 'unauthorized');
  await check(await call({ headers: { origin: 'null' } }), 403, 'unauthorized');
  await check(await call({ headers: { authorization: '' } }), 401, 'unauthorized');
  await check(await call({ headers: { 'content-type': 'text/plain' } }), 400, 'invalid');
  await check(await call({ raw: '{' }), 400, 'invalid');
  await check(await call({ raw: JSON.stringify('Ε'.repeat(2200)) }), 400, 'invalid');
  assert.equal(opened, 0);
});

test('the endpoint rejects revoked, unverified, disabled and stale identities and sanitizes backend failures', async () => {
  let verified = 0;
  const call = (token, current = account) => projectsHandler(request(), {}, {}, async () => ({ auth: {
    verifyIdToken: async (id, revoke) => {
      assert.equal(id, 'fixture');
      assert.equal(revoke, true);
      verified++;
      if (!token) throw new Error('confidential');
      return token;
    },
    getUser: async uid => {
      assert.equal(uid, user.uid);
      if (!current) throw new Error('confidential');
      return current;
    },
  } }));
  await check(await call(null), 401, 'unauthorized');
  await check(await call({ ...user, email_verified: false }), 403, 'unauthorized');
  for (const patch of [{ disabled: true }, { emailVerified: false }, { email: 'other@example.test' }]) {
    await check(await call(user, { ...account, ...patch }), 403, 'unauthorized');
  }
  await check(await call(user, null), 503, 'unavailable');
  assert.equal(verified, 6);
});

test('previews, mismatched projects and malformed service account settings fail closed', async () => {
  const production = { deploy: { context: 'production', published: true } };
  const env = { BILLING_FIREBASE_PROJECT_ID: 'exomatch-pro', BILLING_DATABASE_ID: '(default)',
    BILLING_ORIGIN: origin, BILLING_FIREBASE_CREDENTIALS: 'private-test-input' };
  for (const context of [{}, production, { deploy: { context: 'deploy-preview', published: false } }]) {
    await check(await projectsHandler(request(), context, env), 503, 'unavailable');
  }
  for (const patch of [{ BILLING_DATABASE_ID: 'other' }, { BILLING_FIREBASE_PROJECT_ID: 'other' },
    { BILLING_FIREBASE_CREDENTIALS: '{}' }, { FIRESTORE_EMULATOR_HOST: 'localhost' }]) {
    await check(await projectsHandler(request(), production, { ...env, ...patch }), 503, 'unavailable');
  }
});

test('expired transaction handles get one bounded retry with the exact same write', async () => {
  const write = () => 'receipt';
  for (const error of [{ code: 10 }, { code: 3, details: 'Transaction is invalid or closed.' }]) {
    let calls = 0;
    const db = { async runTransaction(fn, options) {
      assert.equal(fn, write);
      if (++calls === 1) throw error;
      assert.equal(options.maxAttempts, 2);
      return fn();
    } };
    assert.equal(await commitProject(db, write), 'receipt');
    assert.equal(calls, 2);
  }
  for (const error of [new Error('limit'), { code: 3, details: 'bad query' }, { code: 7 }, { code: 10 }]) {
    let calls = 0;
    const db = { async runTransaction() { calls++; throw error; } };
    await assert.rejects(commitProject(db, write), e => e === error);
    assert.equal(calls, error.code === 10 ? 2 : 1);
  }
});
