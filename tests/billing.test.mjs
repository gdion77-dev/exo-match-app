import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createBilling } from '../netlify/lib/billing.mjs';
import { runRenewals } from '../netlify/lib/renewals.mjs';

const jan = Date.UTC(2028, 0, 31, 12);
const feb = Date.UTC(2028, 1, 29, 12);
const mar = Date.UTC(2028, 2, 31, 12);
const uid = 'test-owner';
const orderCode = '9876543210123457';
const body = { action: 'checkout', plan: 'BASIC', consent: true, consentVersion: 'monthly-v1' };

// Only an isolated scoped reference is available. Serialize transactions, discard
// pending writes on failure and require reads to precede writes, as in Firestore.
function memoryScope(environment) {
  let records = new Map(), queue = Promise.resolve();
  function doc(path) {
    const id = path.split('/').at(-1);
    const ref = {
      id, path,
      async get() {
        const value = records.get(path);
        return { ref, id, exists: records.has(path), data: () => structuredClone(value) };
      },
    };
    return ref;
  }
  return {
    id: environment,
    collection(name) {
      const prefix = 'vivaBilling/' + environment + '/' + name + '/';
      let rows = [...records].filter(([key]) => key.startsWith(prefix));
      return {
        doc(id) { return doc(prefix + id); },
        where(key, op, n) {
          assert.ok(op === '>' || op === '<=' || op === '==');
          rows = rows.filter(([, r]) => op === '>' ? r[key] > n : op === '==' ? r[key] === n : r[key] <= n);
          return this;
        },
        orderBy(key) { rows.sort((a, b) => a[1][key] - b[1][key]); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async get() { return { docs: await Promise.all(rows.map(([key]) => doc(key).get())) }; },
      };
    },
    firestore: {
      runTransaction(fn) {
        const job = queue.then(async () => {
          const next = new Map(records);
          let writing = false;
          const tx = {
            get(ref) { assert.equal(writing, false); return ref.get(); },
            set({ path }, value, options) {
              writing = true;
              next.set(path, structuredClone(options?.merge || options?.mergeFields ? { ...next.get(path), ...value } : value));
            },
            create(ref, value) { assert.ok(!next.has(ref.path)); tx.set(ref, value); },
            update(ref, patch) { assert.ok(next.has(ref.path)); tx.set(ref, patch, { merge: true }); },
            delete(ref) { writing = true; next.delete(ref.path); },
          };
          const result = await fn(tx);
          records = next;
          return result;
        });
        queue = job.catch(() => {});
        return job;
      },
    },
  };
}

function fixture({ legacy = false, environment = 'demo' } = {}) {
  const scope = memoryScope(environment);
  const orders = [], charges = [], payments = new Map();
  let time = jan;
  const now = () => time;
  function sale({ reference, amountCents }, overrides = {}) {
    const tx = {
      transactionId: randomUUID(), orderCode, reference, amountCents, currencyCode: '978',
      statusId: 'F', transactionTypeId: 5, paid: true, recurring: true, parentId: null,
      sourceCode: '1234', insDate: new Date(time).toISOString(), ...overrides,
    };
    payments.set(tx.transactionId, tx);
    return tx;
  }
  const viva = {
    checkoutUrl: code => 'https://demo.vivapayments.com/web/checkout?ref=' + code,
    async createOrder(order) {
      orders.push(order);
      const code = String(BigInt(orderCode) + BigInt(orders.length - 1));
      return { orderCode: code, checkoutUrl: viva.checkoutUrl(code) };
    },
    async retrieveTransaction(id) {
      if (!payments.has(id)) throw new Error('transaction unavailable');
      return { ...payments.get(id) };
    },
    async chargeRecurring(order) {
      charges.push(order);
      const tx = sale(order, { recurring: false, parentId: order.initialTransactionId, orderCode: '9876543210123458' });
      return { transactionId: tx.transactionId };
    },
  };
  const b = createBilling({ scope, viva, environment, now, hasLegacy: async () => legacy });
  return {
    ...b, scope, viva, orders, charges, payments,
    setTime: ms => { time = ms; },
    run: () => runRenewals({ scope, viva, now, canRenew: async () => true, settle: b.settle }),
    async start(patch = {}) {
      await b.checkout(uid, body);
      return sale(orders[0], patch);
    },
  };
}

test('checkout rejects forged pricing, account identifiers and missing or stale consent before contacting Viva', async () => {
  const f = fixture();
  for (const patch of [
    { plan: 'ADMIN' }, { plan: 'constructor' }, { plan: 'basic' }, { uid: 'other' },
    { amount: 1 }, { amountCents: 2 }, { consent: false }, { consent: 'true' },
    { consent: undefined }, { consentVersion: 'monthly-old' },
  ]) await assert.rejects(() => f.checkout(uid, { ...body, ...patch }));
  assert.equal(f.orders.length, 0);
  assert.equal((await f.status(uid)).active, false);
  const old = fixture({ legacy: true });
  await assert.rejects(() => old.checkout(uid, body));
  assert.equal(old.orders.length, 0);
});

test('one checkout per account, fixed prices in cents, no access from the redirect alone', async () => {
  for (const [plan, cents] of [['BASIC', 1990], ['PRO', 3990]]) {
    const f = fixture();
    const checkout = () => f.checkout(uid, { ...body, plan });
    const results = await Promise.allSettled([checkout(), checkout(), checkout()]);
    const ok = results.filter(r => r.status === 'fulfilled');
    assert.ok(ok.length);
    for (const { value } of ok) {
      assert.equal(value.checkoutUrl, f.viva.checkoutUrl(orderCode));
      assert.equal(value.environment, 'demo');
    }
    assert.equal(f.orders.length, 1);
    assert.equal(f.orders[0].amountCents, cents);
    assert.equal((await f.status(uid)).active, false);
    await assert.rejects(() => f.settle({ uid, transactionId: randomUUID(), orderCode }));
    assert.equal((await f.status(uid)).active, false);
  }
});

test('unknown, pending or mismatched Viva payments never grant access', async () => {
  for (const patch of [
    { amountCents: 1989 }, { amountCents: 3990 }, { currencyCode: '840', paid: false },
    { reference: randomUUID() }, { orderCode: '9876543210123456' },
    { statusId: 'A', paid: false }, { transactionTypeId: 7, paid: false },
  ]) {
    const f = fixture();
    const { transactionId } = await f.start(patch);
    await assert.rejects(() => f.settle({ transactionId, uid, orderCode }));
    assert.equal((await f.status(uid)).active, false);
    assert.equal((await f.run()).processed, 0);
  }
});

test('owner check and demo separation hold even for a valid Viva transaction', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await assert.rejects(() => f.settle({ uid: 'other', transactionId, orderCode }));
  await assert.rejects(() => f.settle({ uid, transactionId, orderCode: '9876543210123456' }));
  assert.equal((await f.status(uid)).active, false);
  const live = createBilling({ environment: 'live', scope: memoryScope('live'), viva: f.viva, now: () => jan });
  await assert.rejects(() => live.settle({ transactionId, reference }));
  await f.settle({ uid, transactionId, orderCode });
  assert.equal((await live.status(uid)).active, false);
  assert.equal((await f.status('other')).active, false);
  assert.equal((await f.status(uid)).environment, 'demo');
  assert.equal((await f.scope.collection('invoices').get()).docs.length, 0);
});

test('webhook and return settle once, cancellation keeps the paid term and cannot be undone by replay', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await Promise.all([f.settle({ transactionId, reference }), f.settle({ uid, orderCode, transactionId })]);
  const status = await f.status(uid);
  assert.equal(status.plan, 'BASIC');
  assert.equal(status.active, true);
  assert.equal(status.autoRenew, true);
  assert.equal(status.until, feb);
  assert.equal(status.canCheckout, false);
  await assert.rejects(() => f.checkout(uid, body));
  await f.cancel(uid);
  await f.settle({ transactionId, reference });
  const cancelled = await f.status(uid);
  assert.equal(cancelled.autoRenew, false);
  assert.equal(cancelled.until, feb);
  assert.equal(cancelled.active, true);
  f.setTime(feb);
  assert.equal((await f.run()).processed, 0);
  assert.equal(f.charges.length, 0);
  assert.equal((await f.status(uid)).active, false);
});

test('one verified renewal restores the original anchor after a shorter month', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await f.settle({ transactionId, reference });
  f.setTime(feb);
  const reports = await Promise.all([f.run(), f.run()]);
  assert.equal(reports.reduce((n, r) => n + r.settled, 0), 1);
  assert.equal(f.charges.length, 1);
  assert.equal(f.charges[0].initialTransactionId, transactionId);
  assert.equal(f.charges[0].amountCents, 1990);
  const renewed = [...f.payments.keys()].at(-1);
  await f.settle({ transactionId: renewed, reference: f.charges[0].reference });
  const status = await f.status(uid);
  assert.equal(status.until, mar);
  assert.equal(status.autoRenew, true);
  assert.equal(status.active, true);
});

test('cancellation during an in-flight charge stops future billing even on delayed verification', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await f.settle({ transactionId, reference });
  f.setTime(feb);
  const charge = f.viva.chargeRecurring;
  f.viva.chargeRecurring = async order => {
    await f.cancel(uid);
    return charge(order);
  };
  assert.equal((await f.run()).settled, 1);
  const status = await f.status(uid);
  assert.equal(status.until, mar);
  assert.equal(status.autoRenew, false);
  f.setTime(mar);
  assert.equal((await f.run()).processed, 0);
  assert.equal(f.charges.length, 1);
});

test('first payment, duplicate callbacks and renewal only record payments, never invoices', async () => {
  const f = fixture({ environment: 'live' });
  const { transactionId, reference } = await f.start();
  await Promise.all([f.settle({ transactionId, reference }), f.settle({ uid, transactionId, orderCode })]);
  assert.equal((await f.scope.collection('payments').get()).docs.length, 1);
  assert.equal((await f.scope.collection('invoices').get()).docs.length, 0);
  f.setTime(feb);
  assert.equal((await f.run()).settled, 1);
  const receipts = await f.scope.collection('payments').get();
  assert.equal(receipts.docs.length, 2);
  assert.ok(receipts.docs.every(d => d.data().uid === uid && d.data().amountCents === 1990));
  assert.equal((await f.scope.collection('invoices').get()).docs.length, 0);
});

test('a paid card without recurring support cannot trigger automatic renewals', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start({ recurring: false });
  await f.settle({ transactionId, reference });
  const status = await f.status(uid);
  assert.equal(status.active, true);
  assert.equal(status.autoRenew, false);
  assert.equal(status.review, true);
  f.setTime(feb);
  assert.equal((await f.run()).processed, 0);
});

test('only a verified reversal places renewals on hold and replay cannot restart them', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await f.settle({ transactionId, reference });
  await assert.rejects(() => f.reversal(transactionId));
  assert.equal((await f.status(uid)).autoRenew, true);
  Object.assign(f.payments.get(transactionId), { statusId: 'R', paid: false, recurring: false });
  await f.reversal(transactionId);
  await f.settle({ transactionId, reference });
  const status = await f.status(uid);
  assert.equal(status.review, true);
  assert.equal(status.autoRenew, false);
  f.setTime(feb);
  assert.equal((await f.run()).processed, 0);
});

test('a timed-out renewal resumes only after an independently verified notification, without charging again', async () => {
  const f = fixture();
  const { transactionId, reference } = await f.start();
  await f.settle({ transactionId, reference });
  f.setTime(feb);
  const charge = f.viva.chargeRecurring;
  f.viva.chargeRecurring = async order => {
    await charge(order);
    throw new Error('timeout after provider accepted the charge');
  };
  assert.equal((await f.run()).review, 1);
  assert.equal((await f.status(uid)).active, false);
  assert.equal((await f.run()).processed, 0);
  const renewed = [...f.payments.keys()].at(-1);
  await f.settle({ transactionId: renewed, reference: f.charges[0].reference });
  const status = await f.status(uid);
  assert.equal(status.active, true);
  assert.equal(status.until, mar);
  assert.equal(status.review, false);
  assert.equal(f.charges.length, 1);
});

test('late confirmation of a superseded order cannot grant a second mandate or alter the paid plan', async () => {
  const f = fixture();
  const old = await f.start();
  f.setTime(jan + 31 * 60_000);
  const retry = await f.checkout(uid, { ...body, plan: 'PRO' });
  const newCode = new URL(retry.checkoutUrl).searchParams.get('ref');
  const current = { ...old, ...f.orders[1], transactionId: randomUUID(), orderCode: newCode };
  f.payments.set(current.transactionId, current);
  await f.settle({ transactionId: current.transactionId, orderCode: newCode, uid });
  const paid = await f.status(uid);
  assert.equal(paid.plan, 'PRO');
  await f.settle({ transactionId: old.transactionId, reference: old.reference });
  const after = await f.status(uid);
  assert.equal(after.plan, 'PRO');
  assert.equal(after.until, paid.until);
  assert.equal(after.autoRenew, false);
  assert.equal(after.review, true);
});

test('Default refund for an unknown order cannot contact Viva or modify the subscription',async()=>{
  const f=fixture();
  let requests=0;
  f.viva.retrieveTransaction=async()=>{requests++;throw Error('unexpected lookup')};
  await f.reversal(randomUUID(),{defaultSource:true,orderCode});
  assert.equal(requests,0);
  assert.equal((await f.scope.collection('payments').get()).docs.length,0);
  assert.equal((await f.scope.collection('subscriptions').get()).docs.length,0);
});

test('a refund received before the known order settles must be retried',async()=>{
  const f=fixture();
  const t=await f.start();
  await assert.rejects(f.reversal(t.transactionId,{defaultSource:true,orderCode}),e=>e.status===409);
  assert.equal((await f.scope.collection('payments').get()).docs.length,0);
});

test('the original transaction must independently match a known Default refund and show reversal',async()=>{
  const f=fixture();
  const t=await f.start();
  await f.settle({transactionId:t.transactionId, reference:t.reference});
  const verify=code=>f.reversal(t.transactionId,{defaultSource:true,orderCode:code});
  await assert.rejects(verify(orderCode),e=>e.status===409);
  Object.assign(t,{statusId:'X',paid:false,recurring:false});
  await assert.rejects(verify('9000000000000001'),e=>e.status===409);
  assert.equal((await f.status(uid)).autoRenew,true);
  await verify(orderCode);
  const sub=await f.status(uid);
  assert.equal(sub.autoRenew,false);
  assert.equal(sub.review,true);
  assert.equal(sub.until,feb);
});

test('replayed verified refunds preserve first review time and never initiate another charge',async()=>{
  const f=fixture();
  const t=await f.start();
  await f.settle({transactionId:t.transactionId, reference:t.reference});
  Object.assign(t,{statusId:'R',paid:false,recurring:false});
  const processRefund=()=>f.reversal(t.transactionId,{defaultSource:true,orderCode});
  await Promise.all([processRefund(),processRefund()]);
  const ref=f.scope.collection('subscriptions').doc(uid);
  const first=(await ref.get()).data();
  assert.equal(first.reversedAt,jan);
  f.setTime(jan+90000);
  await processRefund();
  assert.deepEqual((await ref.get()).data(),first);
  f.setTime(mar);
  assert.equal((await f.run()).processed,0);
  assert.equal(f.charges.length,0);
});

test('Default reversal for a pending renewal with a new order code must be retried', async () => {
  const f = fixture();
  const first = await f.start();
  await f.settle({ transactionId: first.transactionId, reference: first.reference });
  f.setTime(feb + 1);
  const originalLookup = f.viva.retrieveTransaction;
  f.viva.retrieveTransaction = async () => { throw new Error('simulated temporary failure'); };
  assert.equal((await f.run()).review, 1);
  const renewal = [...f.payments.values()].find(tx => tx.parentId === first.transactionId);
  assert.notEqual(renewal.orderCode, first.orderCode);
  const refund = () => f.reversal(renewal.transactionId, { defaultSource: true, orderCode: renewal.orderCode });
  await assert.rejects(refund(), error => error.status === 409);
  f.viva.retrieveTransaction = originalLookup;
  await f.settle({ transactionId: renewal.transactionId, reference: renewal.reference });
  Object.assign(renewal, { statusId: 'R', paid: false, recurring: false });
  await refund();
  const after = await f.status(uid);
  assert.equal(after.review, true);
  assert.equal(after.autoRenew, false);
  assert.equal(f.charges.length, 1);
});
