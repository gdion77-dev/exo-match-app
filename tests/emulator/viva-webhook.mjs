// Auth and Firestore emulators only. All Viva traffic is simulated in memory.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { connect, settings } from '../../netlify/lib/runtime.mjs';
import { account, webhook } from '../../netlify/lib/handlers.mjs';
import { runRenewals } from '../../netlify/lib/renewals.mjs';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
const project = 'demo-exomatch-local', origin = 'https://localtest.example.org';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8873');
assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9194');
assert.equal(process.env.GOOGLE_CLOUD_PROJECT, project);
assert.equal(process.env.GCLOUD_PROJECT, project);
assert(!process.env.GOOGLE_APPLICATION_CREDENTIALS && !process.env.FIREBASE_TOKEN);
const fakeCredentials = {
    project_id: project, client_email: 'local-only@demo-exomatch-local.iam.gserviceaccount.com', private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' })
};
const context = { ip: '20.50.240.57', deploy: { context: 'deploy-preview', published: false } };
const env = {
    VIVA_ENV: 'demo',
    BILLING_ORIGIN: origin,
    BILLING_DATABASE_ID: '(default)',
    BILLING_FIREBASE_PROJECT_ID: project,
    BILLING_FIREBASE_CREDENTIALS: JSON.stringify(fakeCredentials),
    VIVA_CLIENT_ID: 'fake-local',
    VIVA_CLIENT_SECRET: 'fake-local',
    VIVA_API_KEY: 'fake-local',
    VIVA_MERCHANT_ID: randomUUID(),
    VIVA_SOURCE_CODE: '3123',
    VIVA_RENEWALS_ENABLED: 'true'
};
let refundMode = false;
const localFetch = globalThis.fetch;
let order = null, reference = null, amount = 0, txId, orders = 0, renewCalls = 0, firstId;
globalThis.fetch = async (url, options) => {
    if (new URL(url).origin === 'http://127.0.0.1:9194')
        return localFetch(url, options);
    if (url === 'https://demo-accounts.vivapayments.com/connect/token')
        return Response.json({ access_token: 'local.mock', expires_in: 3600, token_type: 'Bearer' });
    if (url === 'https://demo-api.vivapayments.com/checkout/v2/orders') {
        const data = JSON.parse(options.body);
        assert.equal(data.allowRecurring, true);
        assert.equal(data.sourceCode, '3123');
        reference = data.merchantTrns;
        amount = data.amount;
        order = String(9800000000000000n + BigInt(++orders));
        txId = randomUUID();
        firstId = txId;
        return Response.json({ orderCode: order });
    }
    if (url === 'https://demo-api.vivapayments.com/checkout/v2/transactions/' + txId) {
        return Response.json({
            transactionId: txId, sourceCode: '3123', orderCode: order, statusId: refundMode ? 'R' : 'F', amount: amount / 100, merchantTrns: reference, transactionTypeId: 5, insDate: new Date().toISOString(), currencyCode: 978, recurringSupport: true, parentId: txId === firstId ? null : firstId
        });
    }
    if (url === 'https://demo.vivapayments.com/api/transactions/' + firstId) {
        const data = JSON.parse(options.body);
        assert.equal(data.sourceCode, '3123');
        reference = data.merchantTrns;
        txId = randomUUID();
        renewCalls++;
        return Response.json({ Amount: amount / 100, TransactionId: txId, Success: true, ErrorCode: 0, StatusId: 'F', CurrencyCode: '978' });
    }
    throw Error('External call blocked in test');
};
const step = (s) => console.log('PASS ' + s);
const authenticate = async (email, password) => {
    const response = await localFetch('http://127.0.0.1:9194/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: true }) });
    assert.equal(response.status, 200);
    return (await response.json()).idToken;
};
async function call(idToken, data, options = env) {
    const res = await account(new Request(origin + '/.netlify/functions/billing', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + idToken, origin }, body: JSON.stringify(data) }), context, options);
    return { status: res.status, ...await res.json() };
}
try {
    const cfg = settings(env, context);
    const { scope, billing, canRenew, viva } = await connect(cfg);
    const auth = getAuth(getApps()[0]);
    const password = randomUUID() + 'x1', email = 'synthetic@example.test';
    const { uid } = await auth.createUser({ email, password, emailVerified: false });
    const stat = { action: 'status' };
    const unverified = await authenticate(email, password);
    assert.equal((await call(unverified, stat)).status, 403);
    assert.equal(await canRenew(uid), false);
    step('unverified account excluded');
    await auth.updateUser(uid, { emailVerified: true });
    const token = await authenticate(email, password);
    const initial = await call(token, stat);
    assert.equal(initial.status, 200);
    assert.equal(initial.canCheckout, true);
    step('verified Firebase Auth token and default Firestore');
    const pay = { action: 'checkout', plan: 'BASIC', consent: true, consentVersion: 'monthly-v1' };
    assert.equal((await call(token, pay, { ...env,
        VIVA_RENEWALS_ENABLED: 'false' })).status, 503);
    assert.equal((await call(token, { ...pay, consent: false })).status, 400);
    assert.equal(orders, 0);
    step('paused billing and missing consent block checkout');
    const legacy = scope.firestore.doc('customers/' + uid + '/subscriptions/example');
    await legacy.set({ status: 'active' });
    assert.equal((await call(token, stat)).canCheckout, false);
    assert.equal(await canRenew(uid), false);
    await legacy.set({ status: 'expired' });
    assert.equal(await canRenew(uid), true);
    step('legacy and expired subscription handling');
    const checkout = await call(token, pay);
    assert.equal(checkout.status, 200);
    assert.equal(amount, 1990);
    assert.equal((await call(token, pay)).checkoutUrl, checkout.checkoutUrl);
    assert.equal(orders, 1);
    step('reuse single simulated order in Firestore');
    const notify = async (source) => {
        const data = { EventTypeId: 1796, EventData: { MerchantId: env.VIVA_MERCHANT_ID, SourceCode: source, TransactionId: txId, MerchantTrns: reference } };
        return webhook(new Request(origin + '/.netlify/functions/viva-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }), context, env);
    };
    assert.equal((await notify('2901')).status, 200);
    assert.equal((await call(token, stat)).active, false);
    step('isolated Booking 2901');
    assert.equal((await notify('3123')).status, 200);
    const active = await call(token, stat);
    assert.equal(active.active, true);
    assert.equal(active.plan, 'BASIC');
    assert.equal(active.autoRenew, true);
    assert.equal((await notify('3123')).status, 200);
    assert.equal((await call(token, { action: 'confirm', transactionId: txId, orderCode: order })).until, active.until);
    assert.equal((await scope.collection('payments').get()).size, 1);
    step('ExoMatch 3123 mock settlement, replay and confirmation');
    const result = await runRenewals({ scope, viva, canRenew, settle: billing.settle, now: () => active.until + 1500 });
    assert.equal(renewCalls, 1);
    assert.equal(result.settled, 1);
    const next = await call(token, stat);
    assert.ok(next.until > active.until);
    step('real Firestore due query and mock renewal');
    const ended = await call(token, { action: 'cancel' });
    assert.equal(ended.active, true);
    assert.equal(ended.autoRenew, false);
    assert.equal(ended.until, next.until);
    step('cancellation keeps remaining days');
    await auth.updateUser(uid, { disabled: true });
    assert.equal(await canRenew(uid), false);
    assert.equal((await call(token, stat)).status, 401);
    step('disabled account excluded');
    // Refund notifications must be reconciled with the verified original sale.
    const acct2 = await auth.createUser({ email: 'refund-test@example.test', password, emailVerified: true });
    const token2 = await authenticate(acct2.email, password);
    assert.equal((await call(token2, pay)).status, 200);
    const parent = txId, refund = randomUUID();
    const reversal = async (source) => {
        const mock = { EventTypeId: 1797, EventData: { MerchantId: env.VIVA_MERCHANT_ID, SourceCode: source, ParentId: parent, TransactionId: refund,
                OrderCode: order, MerchantTrns: null, StatusId: 'F', TransactionTypeId: 7, CurrencyCode: '978', Amount: -19.90 } };
        const req = new Request(origin + '/.netlify/functions/viva-webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mock) });
        return webhook(req, context, env);
    };
    assert.equal((await reversal('Default')).status, 409);
    assert.equal((await notify('3123')).status, 200);
    assert.equal((await call(token2, stat)).autoRenew, true);
    step('out-of-order refund waits for a verified receipt');
    assert.equal((await reversal('Default')).status, 409);
    assert.equal((await call(token2, stat)).autoRenew, true);
    step('unconfirmed refund cannot alter a subscription');
    refundMode = true;
    assert.equal((await reversal('2901')).status, 200);
    assert.equal((await call(token2, stat)).autoRenew, true);
    step('Booking reversal cannot pause an ExoMatch subscription');
    assert.equal((await reversal('Default')).status, 200);
    const snap = scope.collection('subscriptions').doc(acct2.uid);
    const old = (await snap.get()).data();
    assert.equal(old.review, true);
    assert.equal(old.autoRenew, false);
    assert.equal(old.dueAt, null);
    step('verified Default refund on an existing ExoMatch order pauses renewal');
    assert.equal((await reversal('3123')).status, 200);
    assert.deepEqual((await snap.get()).data(), old);
    assert.equal(renewCalls, 1);
    step('duplicate refund leaves original review state unchanged');
}
finally {
    globalThis.fetch = localFetch;
    await Promise.all(getApps().map(a => deleteApp(a)));
}
