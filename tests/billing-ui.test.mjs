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
