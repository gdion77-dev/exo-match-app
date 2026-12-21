import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runRenewals } from '../netlify/lib/renewals.mjs';

const now = Date.UTC(2026, 11, 21, 12);
const day = 86_400_000;
function subscription(overrides = {}) {
  return {
    uid: 'user', plan: 'BASIC', amountCents: 1990, initialTransactionId: randomUUID(),
    autoRenew: true, consentVersion: 'monthly-v1', consentAt: now - 30 * day,
    until: now, dueAt: now, anchorDay: 21, pendingRenewal: null, review: false,
    ...overrides,
  };
}

// Model Firestore serializable commits, with an intentionally stale initial query.
function fixture(...subscriptions) {
  const subs = new Map(subscriptions.map(sub => [sub.uid, sub]));
  const attempts = new Map();
  const charges = [], settlements = [];
  let queue = Promise.resolve();
  const scope = {
    collection(name) {
      const store = name === 'subscriptions' ? subs : attempts;
      let docs = [...store].map(([id, value]) => ({ ref: { id, store }, value }));
      return {
        doc(id) { return { id, store }; },
        where(field, op, val) {
          docs = docs.filter(d => op === '>' ? d.value[field] > val : d.value[field] <= val);
          return this;
        },
        orderBy(field) { docs.sort((a, b) => a.value[field] - b.value[field]); return this; },
        limit(n) { docs = docs.slice(0, n); return this; },
        async get() { return { docs }; },
      };
    },
    firestore: {
      runTransaction(fn) {
        const job = queue.then(async () => {
          const writes = [];
          const result = await fn({
            async get(ref) { return { data: () => ref.store.get(ref.id) }; },
            create(ref, value) {
              assert.equal(ref.store.has(ref.id), false);
              writes.push(() => ref.store.set(ref.id, value));
            },
            update(ref, patch) {
              assert.ok(ref.store.has(ref.id));
              writes.push(() => ref.store.set(ref.id, { ...ref.store.get(ref.id), ...patch }));
            },
          });
          writes.forEach(write => write());
          return result;
        });
        queue = job.catch(() => {});
        return job;
      },
    },
  };
  const run = (options = {}) => runRenewals({
    scope, now: () => now, canRenew: async () => true,
    viva: { async chargeRecurring(order) { charges.push(order); return { transactionId: randomUUID() }; } },
    settle: async data => { settlements.push(data); },
    ...options,
  });
  return { subs, attempts, charges, settlements, run };
}

test('concurrent schedulers reserve once and delegate activation only to verified settlement', async () => {
  const initial = subscription();
  const f = fixture(initial);
  const reports = await Promise.all([f.run(), f.run(), f.run()]);
  assert.equal(reports.reduce((n, r) => n + r.settled, 0), 1);
  assert.equal(f.charges.length, 1);
  assert.equal(f.attempts.size, 1);
  const { reference, amountCents, initialTransactionId } = f.charges[0];
  assert.equal(amountCents, 1990);
  assert.equal(initialTransactionId, initial.initialTransactionId);
  assert.deepEqual(f.subs.get('user'), { ...initial, dueAt: null, pendingRenewal: reference });
  const attempt = f.attempts.get(reference);
  assert.deepEqual(attempt, {
    kind: 'renewal', uid: initial.uid, plan: 'BASIC', amountCents, initialTransactionId,
    periodStart: initial.until, createdAt: now, state: 'pending', reference,
    transactionId: f.settlements[0].transactionId,
  });
  assert.deepEqual(f.settlements, [{ reference, transactionId: attempt.transactionId }]);
});

test('stale dates, missing or conflicting consent, unresolved charges and invalid plans never charge', async () => {
  for (const patch of [
    { consentAt: null }, { consentAt: now + 1 }, { consentVersion: 'different' },
    { initialTransactionId: '' }, { amountCents: 3990 }, { plan: 'other' },
    { pendingRenewal: randomUUID() }, { review: true }, { anchorDay: 0 },
    { until: now + 1 }, { dueAt: now - day - 1, until: now - day - 1 },
  ]) {
    const f = fixture(subscription(patch));
    assert.equal((await f.run()).review, 1);
    assert.equal(f.charges.length + f.settlements.length + f.attempts.size, 0);
    assert.equal(f.subs.get('user').review, true);
    assert.equal(f.subs.get('user').dueAt, null);
  }
});

test('cancellation committed after the query wins before reservation', async () => {
  const f = fixture(subscription());
  const report = f.run();
  f.subs.set('user', { ...f.subs.get('user'), autoRenew: false, dueAt: null });
  assert.equal((await report).skipped, 1);
  assert.equal(f.charges.length + f.attempts.size, 0);
});

test('scheduler refuses to charge if the settlement verifier is unavailable', async () => {
  const f = fixture(subscription());
  await assert.rejects(f.run({ settle: null }), /unavailable/);
  assert.equal(f.charges.length + f.attempts.size, 0);
});

test('initial charge ID cannot be replayed as a new payment', async () => {
  const initial = subscription();
  const f = fixture(initial);
  const report = await f.run({
    viva: { async chargeRecurring() { return { transactionId: initial.initialTransactionId }; } },
  });
  assert.equal(report.review, 1);
  assert.equal(f.settlements.length, 0);
  assert.equal(f.subs.get('user').until, now);
});

test('ambiguous outcome is held once without exposing data or collecting again', async () => {
  const f = fixture(subscription());
  let calls = 0;
  const report = await f.run({ viva: { async chargeRecurring() {
    calls++;
    throw new Error('timeout with potential customer information');
  } } });
  assert.deepEqual(report, { processed: 1, review: 1, settled: 0, skipped: 0, failed: 0 });
  assert.equal(calls, 1);
  assert.ok(f.attempts.has(f.subs.get('user').pendingRenewal));
  assert.equal(f.subs.get('user').review, true);
  assert.equal(f.subs.get('user').until, now);
  assert.equal((await f.run()).processed, 0);
  assert.equal(f.settlements.length, 0);
});

test('verification failure preserves the transaction for reconciliation and never extends access', async () => {
  const f = fixture(subscription());
  const report = await f.run({ settle: async () => { throw new Error('not verified'); } });
  assert.equal(report.review, 1);
  assert.ok(f.attempts.get(f.charges[0].reference).transactionId);
  assert.equal(f.subs.get('user').until, now);
  assert.equal((await f.run()).processed, 0);
});

test('webhook completing during charge is never overwritten by a late exception', async () => {
  const f = fixture(subscription());
  const transactionId = randomUUID();
  const report = await f.run({
    viva: { async chargeRecurring({ reference }) {
      f.attempts.set(reference, { ...f.attempts.get(reference), state: 'paid', transactionId });
      f.subs.set('user', { ...f.subs.get('user'), until: now + 31 * day, pendingRenewal: null, autoRenew: false });
      return { transactionId };
    } },
    settle: async () => { throw new Error('webhook already settled'); },
  });
  assert.equal(report.skipped, 1);
  assert.equal([...f.attempts.values()][0].state, 'paid');
  assert.equal(f.subs.get('user').review, false);
  assert.equal(f.subs.get('user').autoRenew, false);
  assert.equal(f.subs.get('user').dueAt, null);
});

test('only due subscriptions are charged, oldest first under a batch limit', async () => {
  const f = fixture(subscription(), subscription({ uid: 'later', dueAt: now + 1, until: now + 1 }),
    subscription({ uid: 'first', plan: 'PRO', amountCents: 3990, dueAt: now - 500, until: now - 500 }));
  assert.equal((await f.run({ limit: 1 })).processed, 1);
  assert.equal(f.charges[0].amountCents, 3990);
  assert.equal((await f.run()).settled, 1);
  assert.equal(f.charges.length, 2);
  assert.equal(f.charges[1].amountCents, 1990);
});

test('renewal requires an eligible verified account and fails safely on unavailable checks', async () => {
  const f = fixture(subscription());
  await assert.rejects(f.run({ canRenew: null }), /unavailable/);
  assert.equal((await f.run({ canRenew: async () => { throw new Error('offline'); } })).failed, 1);
  assert.equal((await f.run({ canRenew: async () => false })).review, 1);
  assert.equal(f.charges.length + f.attempts.size, 0);
});
