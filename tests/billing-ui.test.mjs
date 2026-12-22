import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { PRICE_CENTS, CONSENT_VERSION } from '../netlify/lib/plans.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const source = read('src/Billing.tsx');
const logic = source.slice(source.indexOf('const plans ='), source.indexOf('type PanelProps'));
const auth = { currentUser: null };
const { plans, isStatus, checkoutTarget, billingRequest } = new Function('auth', 'fetch',
  stripTypeScriptTypes(logic.replace('export type', 'type').replace('export async', 'async')) +
  '\nreturn { plans, isStatus, checkoutTarget, billingRequest };'
)(auth, () => { throw new Error('No requests allowed'); });

test('both apps display the server prices, require opt-in and keep demo grants outside the workspace', () => {
  for (const [plan, amount] of Object.entries(PRICE_CENTS)) {
    assert.equal(plans[plan].price, (amount / 100).toFixed(2).replace('.', ',') + ' €');
  }
  assert.ok(source.includes("consentVersion: '" + CONSENT_VERSION + "'"));
  assert.match(source, /\[consent, setConsent\] = useState\(false\)/);
  assert.match(source, /setPlan\(id\); setConsent\(false\)/);
  for (const prefix of ['', 'exo-match-app/']) {
    assert.equal(read(prefix + 'src/Billing.tsx'), source);
    const app = read(prefix + 'src/App.tsx');
    assert.match(app, /status\?\.environment === 'live' && status.active/);
    assert.match(app, /action: 'confirm', orderCode, transactionId/);
    assert.match(app, /usageCount >= 5/);
    assert.doesNotMatch(app, /stripe/i);
    assert.match(read(prefix + 'firestore.rules'), /match \/vivaBilling\/\{document=\*\*\} \{\s+allow read, write: if false/);
  }
});

test('billing POST preserves the site origin without sharing the return path or query', async () => {
  const user = { uid: 'subscriber', emailVerified: true, getIdToken: async () => 'synthetic-token' };
  const post = new Function('auth', 'fetch', stripTypeScriptTypes(
    logic.slice(logic.indexOf('function checkSession'), logic.indexOf('export async function billingRequest'))
  ) + '\nreturn post;')({ currentUser: user }, async (url, options) => {
    assert.equal(url, '/.netlify/functions/billing');
    assert.equal(options.method, 'POST');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.referrerPolicy, 'strict-origin');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    return Response.json({ action: JSON.parse(options.body).action });
  });
  for (const action of ['status', 'checkout', 'confirm', 'cancel']) {
    assert.deepEqual(await post(user, { action }), { action });
  }
});

test('reject cross-environment and untrusted redirects and impossible access states', async () => {
  const good = 'https://demo.vivapayments.com/web/checkout?ref=1234567890123456';
  const data = { checkoutUrl: good, environment: 'demo' };
  assert.equal(checkoutTarget(data, 'demo'), good);
  for (const checkoutUrl of [good+'#redirect',good+'&other=1',good.replace('https:', 'http:'),
    good.replace('demo.', 'www.'),good.replace('.com/', '.com.invalid/'),good.slice(0,-1)]) {
    assert.throws(() => checkoutTarget({ ...data, checkoutUrl }, 'demo'));
  }
  assert.throws(() => checkoutTarget(data,'live'));
  assert.throws(() => checkoutTarget(data,'off'));
  const status = { environment: 'live', active: true, plan: 'PRO', until: Date.now()+1000,
    autoRenew: true, pending: false, review: false, canCheckout: false };
  assert.equal(isStatus(status), true);
  for (const invalid of [{environment:'off'}, {plan:'other'}, {until:null}, {canCheckout:true}]) {
    assert.equal(isStatus({ ...status, ...invalid }), false);
  }
  await assert.rejects(billingRequest({uid:'u'}, {action:'status'}), /unauthorized/);
});

test('payment paths contain no automated invoicing connection or former checkout provider', () => {
  const files = ['.env.example', 'server.ts', 'package.json', 'package-lock.json'];
  for (const dir of ['netlify/lib/', 'netlify/functions/']) {
    files.push(...readdirSync(new URL('../'+dir,import.meta.url)).map(file=>dir+file));
  }
  for (const file of files) assert.doesNotMatch(read(file), /prosvasis|s1cloud|saldoc|stripe|['"]invoices['"]/i, file);
});

for (const prefix of ['', 'exo-match-app/']) {
  test((prefix || 'root') + ' waits for confirmation, rechecks pending callbacks and never grants demo access', async () => {
    const app = read(prefix + 'src/App.tsx');
    const logic = app.slice(app.indexOf('  const checkUserAccess ='), app.indexOf('  useEffect(() => {\n    if (appMode === \'LANDING\')'));
    const user = { uid: 'user', emailVerified: true, email: 'user@example.test' };
    const observed = [];
    let status, access;
    const values = {
      auth: { currentUser: user }, accessRequest: {current: 0}, returnOwner: {current:null},
      returning: {current:new URL('https://preview.example.test/viva/success?s=1111111111111111&t=11111111-2222-3333-4444-555555555555')},
      previousAccess: async () => ({ plan: null, review: false }),
      billingRequest: async (_, { action }) => {
        observed.push(action);
        if (observed.length === 1) throw new Error('pending');
        if (observed.length === 2) return { environment:'demo', active:false, canCheckout:true };
        return { environment: observed.length === 3 ? 'demo' : 'live', active:true, plan:'PRO', canCheckout:false };
      },
      setBilling: s => {status = s;}, setAuthStatus: s => {access = s;},
      setCurrentUser(){}, setBillingMessage(){}, setBillingOpen(){}, setHasPriorAccess(){}, setUserPlan(){}, setUsageCount(){},
    };
    const run = new Function(...Object.keys(values), stripTypeScriptTypes(logic) + '\nreturn checkUserAccess;')(...Object.values(values));
    await run(user);
    assert.equal(access, 'PAYWALL');
    assert.equal(status.pending, true);
    assert.equal(status.canCheckout, false);
    await run(user);
    assert.equal(access, 'PAYWALL');
    assert.equal(status.environment, 'demo');
    assert.equal(values.returning.current, null);
    await run(user);
    assert.equal(access, 'AUTHORIZED');
    assert.deepEqual(observed, ['confirm','status','confirm','status']);
    values.previousAccess = async () => ({ plan: null, review: true });
    values.billingRequest = async () => ({ environment: 'live', active: false, canCheckout: true });
    const checkPrior = () => new Function(...Object.keys(values), stripTypeScriptTypes(logic) + '\nreturn checkUserAccess;')(...Object.values(values))(user);
    await checkPrior();
    assert.equal(access, 'PAYWALL');
    assert.equal(status.canCheckout, false);
    values.previousAccess = async () => ({ plan: 'PRO', review: false });
    await checkPrior();
    assert.equal(access, 'AUTHORIZED');
    await run({ ...user, emailVerified:false });
    assert.equal(access, 'UNVERIFIED_EMAIL');
  });
}

test('both clients show subscription, refund and storage information before checkout', () => {
  assert.match(source, /www\.vivapayments\.com\/Content\/img\/logo_wallet-dark\.svg/);
  assert.match(source, /referrerPolicy="no-referrer"/);
  assert.match(source, /openPolicy\('TOS'\)/);
  assert.match(source, /openPolicy\('PRIVACY'\)/);
  for (const prefix of ['', 'exo-match-app/']) {
    const app = read(prefix + 'src/App.tsx');
    assert.match(app, /openPolicy=\{setLegalModal\}/);
    assert.match(app, /πρόσβαση ενεργοποιείται στον λογαριασμό/);
    assert.match(app, /διατηρείται μέχρι τη λήξη της πληρωμένης περιόδου/);
    assert.match(app, /δεν γίνεται αναλογική επιστροφή/);
    assert.match(app, /εσφαλμένες χρεώσεις και οι επιστροφές που προβλέπει υποχρεωτικά/);
    assert.match(app, /στοιχεία των φακέλων αποθηκεύονται στο Cloud Firestore/);
    assert.doesNotMatch(app, /100% GDPR Compliant|τα πάντα διαγράφονται οριστικά|κρυπτογραφημένο password/i);
  }
});
