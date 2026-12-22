// Run from the repository root with a dedicated, disposable emulator.
// FIRESTORE_EMULATOR_HOST=127.0.0.1:8873 GCLOUD_PROJECT=demo-exomatch-local node tests/firestore-rules.emulator.mjs
// Install compatible firebase and @firebase/rules-unit-testing in an isolated test directory.
// A plain node --test run without an emulator must never clear a database.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const files = process.argv.length > 2 ? process.argv.slice(2) : ['firestore.rules', 'exo-match-app/firestore.rules'];
const projectId = 'demo-exomatch-local';
const host = process.env.FIRESTORE_EMULATOR_HOST;
const skip = !host && process.env.NODE_TEST_CONTEXT ? 'requires an isolated Firestore emulator' : false;

test('the Firestore policies for both app copies match', () => {
  assert.equal(files.length, 2);
  assert.equal(readFileSync(files[0], 'utf8'), readFileSync(files[1], 'utf8'));
});

for (const file of files) test(file + ' client access policy', { skip }, async t => {
  assert.equal(host, '127.0.0.1:8873');
  assert.equal(process.env.GCLOUD_PROJECT, projectId);
  assert.equal(process.env.GOOGLE_CLOUD_PROJECT || projectId, projectId);
  assert(!process.env.GOOGLE_APPLICATION_CREDENTIALS && !process.env.FIREBASE_TOKEN);
  const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
  const { doc, collection, setDoc, updateDoc, deleteDoc, deleteField, getDocFromServer,
    getDocsFromServer, query, where, writeBatch, runTransaction, setLogLevel } = await import('firebase/firestore');
  setLogLevel('silent');
  const rules = readFileSync(file, 'utf8');
  const env = await initializeTestEnvironment({ projectId, firestore: { host: '127.0.0.1', port: 8873, rules } });
  t.after(() => env.cleanup());
  await env.clearFirestore();

  const iso = new Date().toISOString();
  const month = iso.slice(0, 7);
  const email = id => id + '@example.test';
  const user = (uid, verified = true) => env.authenticatedContext(uid, {
    email: email(uid), email_verified: verified
  }).firestore();
  const minimal = id => ({ fullName: '', officeName: '', email: email(id), role: 'user', createdAt: iso });
  const profile = id => ({ ...minimal(id), fullName: 'Synthetic account', profession: 'test',
    phone: '', afm: '', requireInvoice: false, address: '', doy: '' });
  const project = ownerUid => ({ id: 'synthetic', ownerUid, fullName: 'Synthetic record', afm: '-',
    ocwNumber: '-', date: '22/12/2026', listA: [], listB: [], listC: [], listD: [], createdAt: iso });
  const payment = (uid, plan, days = 1) => ({ uid, plan, until: Date.now() + days * 86_400_000, autoRenew: false });
  const usage = count => ({ count, month });
  const seed = data => env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    const batch = writeBatch(db);
    for (const [path, fields] of Object.entries(data)) batch.set(doc(db, path), fields);
    await batch.commit();
  });
  const get = (db, path) => getDocFromServer(doc(db, path));
  const put = (db, path, data, options) => setDoc(doc(db, path), data, options);
  const edit = (db, path, data) => updateDoc(doc(db, path), data);
  const remove = (db, path) => deleteDoc(doc(db, path));
  const list = (db, path, ...filters) => getDocsFromServer(query(collection(db, path), ...filters));
  const allow = (name, action) => t.test(name, async () => { await action(); });
  const deny = (name, action) => t.test(name, () => assert.rejects(action, { code: 'permission-denied' }));
  const anon = env.unauthenticatedContext().firestore();
  const owner = user('basic'), pending = user('basic', false), other = user('other');
  const admin = user('admin'), unverifiedAdmin = user('admin', false), grant = user('grant');
  const legacy = user('legacy');
  const receipt = 'projectCreateRequests/basic/requests/record';
  const sub = 'vivaBilling/live/subscriptions/basic';

  await seed({
    'users/basic': minimal('basic'), 'users/other': profile('other'), 'users/admin': { ...minimal('admin'), role: 'admin' },
    'projects/protected': project('basic'), 'projects/deleted': project('basic'), 'projects/free': project('free'),
    'projects/legacy': { ownerUid: 'legacy', fullName: 'Legacy', legacyField: true },
    'Admin/grant': { status: 'active' }, 'user_usage/basic': usage(5), 'user_usage/pro': usage(6),
    [receipt]: { id: 'synthetic' }, [sub]: payment('basic', 'BASIC'),
    'vivaBilling/live/subscriptions/pro': payment('pro', 'PRO'),
    'vivaBilling/live/subscriptions/expired': payment('expired', 'PRO', -1),
    'vivaBilling/live/payments/record': { uid: 'basic' }, 'vivaBilling/live/attempts/record': { uid: 'basic' },
    'vivaBilling/live/orders/record': { uid: 'basic' },
    'customers/legacy/subscriptions/record': { status: 'active', role: 'BASIC' },
    'customers/trial/subscriptions/record': { status: 'trialing', role: 'PRO' },
    'customers/legacy': {}, 'customers/legacy/payments/old': {}, 'customers/legacy/checkout_sessions/old': {},
    'products/old': {}
  });

  for (const verified of [false, true]) {
    for (const form of [minimal, profile]) {
      const uid = form.name + verified;
      const db = user(uid, verified);
      await allow('transactional signup or recovery ' + uid, () => runTransaction(db, async tx => {
        const ref = doc(db, 'users', uid);
        assert.equal((await tx.get(ref)).exists(), false);
        tx.set(ref, form(uid));
      }));
      await allow('read own profile ' + uid, () => get(db, 'users/' + uid));
    }
  }
  await allow('edit own full profile', () => edit(other, 'users/other', { officeName: 'Synthetic' }));
  await deny('anonymous profile', () => get(anon, 'users/basic'));
  await deny('read another profile', () => get(other, 'users/basic'));
  await deny('enumerate profiles', () => list(other, 'users'));
  await deny('edit another profile', () => edit(other, 'users/basic', { fullName: 'Other' }));
  await deny('unverified profile edit', () => edit(pending, 'users/basic', { fullName: 'Changed' }));
  await deny('admin cannot promote a client', () => edit(admin, 'users/basic', { role: 'admin' }));
  await deny('admin cannot create another profile', () => put(admin, 'users/new', minimal('new')));
  await deny('admin cannot rewrite own role', () => edit(admin, 'users/admin', { role: 'user' }));
  for (const [field, value] of Object.entries({ role: 'admin', email: email('other'), requireInvoice: 'yes',
    phone: 123, afm: [], fullName: false, createdAt: 'bad-date', plan: 'PRO' })) {
    await deny('invalid signup ' + field, () => put(user('bad'), 'users/bad', { ...profile('bad'), [field]: value }));
    await deny('invalid profile edit ' + field, () => edit(owner, 'users/basic', { [field]: value }));
  }
  await deny('rewrite a valid creation date', () => edit(owner, 'users/basic', { createdAt: '2021-01-01T00:00:00.000Z' }));
  await deny('remove role', () => edit(owner, 'users/basic', { role: deleteField() }));
  await deny('unverified profile promotion', () => edit(pending, 'users/basic', { role: 'admin' }));

  const path = 'projects/protected';
  for (const ref of [path, 'users/basic']) {
    await allow('verified admin reads ' + ref, () => get(admin, ref));
    await deny('unverified admin reads ' + ref, () => get(unverifiedAdmin, ref));
    await deny('Pro grant does not confer admin access ' + ref, () => get(grant, ref));
  }
  await allow('read own grant', () => get(grant, 'Admin/grant'));
  await deny('unverified grant read', () => get(user('grant', false), 'Admin/grant'));
  await deny('other grant read', () => get(owner, 'Admin/grant'));
  await deny('self grant', () => put(other, 'Admin/other', { status: 'active' }));
  await deny('client admin grant', () => put(admin, 'Admin/other', { status: 'active' }));
  await allow('project owner query', () => list(owner, 'projects', where('ownerUid', '==', 'basic')));
  await deny('unfiltered project query', () => list(owner, 'projects'));
  await deny('another owner query', () => list(other, 'projects', where('ownerUid', '==', 'basic')));
  for (const [label, client] of Object.entries({ anon, pending, other, unverifiedAdmin })) {
    await deny(label + ' project read', () => get(client, path));
    await deny(label + ' project edit', () => edit(client, path, { fullName: 'Other' }));
    await deny(label + ' project delete', () => remove(client, path));
    await deny(label + ' project create for owner', () => put(client, 'projects/new', project('basic')));
  }
  await allow('existing project read', () => get(owner, path));
  await allow('owner edits project', () => edit(owner, path, { fullName: 'Corrected' }));
  const save = { listA: [{ item: 'synthetic' }], listB: [], listC: [], listD: [], manualMatches: {}, updatedAt: iso };
  await allow('merge autosave', () => put(owner, path, save, { merge: true }));
  await allow('legacy autosave without new fields', () => edit(legacy, 'projects/legacy', save));
  await allow('manual matches', () => edit(owner, path, { manualMatches: { match: 1 } }));
  await allow('read existing project without subscription', () => get(user('free'), 'projects/free'));
  await allow('edit existing project without subscription', () => edit(user('free'), 'projects/free', save));
  await allow('delete own existing project', () => remove(owner, 'projects/deleted'));
  await deny('autosave cannot recreate deleted project', () => put(owner, 'projects/deleted', save, { merge: true }));
  await deny('owner cannot transfer', () => edit(owner, path, { ownerUid: 'other' }));
  await deny('administrator cannot assign to self', () => edit(admin, path, { ownerUid: 'admin' }));
  for (const [key, value] of Object.entries({ id: 'new', createdAt: '2020-01-01T00:00:00.000Z', fullName: '',
    ocwNumber: 4, afm: 5, date: 6, manualMatches: [], listA: {}, listB: false, listC: 5,
    listD: 'wrong', updatedAt: 'invalid', unknownField: 1 })) {
    await deny('project edit ' + key, () => edit(owner, path, { [key]: value }));
  }
  await deny('admin cannot remove project id', () => edit(admin, path, { id: deleteField() }));
  await deny('admin cannot remove creation date', () => edit(admin, path, { createdAt: deleteField() }));

  // Even an entitled client must go through the server, including below the limit.
  await seed({ 'user_usage/fifth': usage(4), 'vivaBilling/live/subscriptions/fifth': payment('fifth', 'BASIC') });
  for (const uid of ['free', 'expired', 'basic', 'fifth', 'pro', 'grant', 'admin', 'legacy', 'trial']) {
    await deny('direct project creation for ' + uid, () => put(user(uid), 'projects/new', project(uid)));
  }
  await deny('client batch cannot authorize a project', () => {
    const db = user('fifth');
    const batch = writeBatch(db);
    batch.update(doc(db, 'user_usage/fifth'), usage(5));
    batch.set(doc(db, 'projects/fifth'), project('fifth'));
    return batch.commit();
  });
  await allow('read own count', () => get(owner, 'user_usage/basic'));
  await deny('unverified count read', () => get(pending, 'user_usage/basic'));
  await deny('read other count', () => get(other, 'user_usage/basic'));
  for (const [label, db] of Object.entries({ owner, admin, pending, other })) {
    await deny(label + ' count change', () => edit(db, 'user_usage/basic', usage(1)));
    await deny(label + ' count delete', () => remove(db, 'user_usage/basic'));
  }
  for (const value of [-1, 0, 2.5, 6, 100]) {
    await deny('count ' + value, () => edit(owner, 'user_usage/basic', { count: value }));
  }
  await deny('count reset', () => edit(owner, 'user_usage/basic', { month: '2099-12', count: 1 }));
  await deny('initial usage', () => put(user('init'), 'user_usage/init', usage(1)));
  await deny('initial usage via admin', () => put(admin, 'user_usage/init', usage(1)));
  await seed({ 'user_usage/basic': { count: 5, month: '2000-01' } });
  await deny('first new month write', () => edit(owner, 'user_usage/basic', usage(1)));
  await allow('legacy subscription lookup', () => list(legacy, 'customers/legacy/subscriptions',
    where('status', 'in', ['tracking', 'active', 'trialing'])));
  for (const ref of ['customers/legacy', 'customers/legacy/subscriptions/record',
    'customers/legacy/payments/old', 'customers/legacy/checkout_sessions/old']) {
    await allow('read own history ' + ref, () => get(legacy, ref));
    await deny('read unverified history ' + ref, () => get(user('legacy', false), ref));
    await deny('read another history ' + ref, () => get(other, ref));
    await deny('change history ' + ref, () => edit(legacy, ref, { role: 'PRO' }));
  }
  await deny('new checkout session', () => put(legacy, 'customers/legacy/checkout_sessions/new', {}));
  await deny('new payment', () => put(legacy, 'customers/legacy/payments/new', {}));
  await allow('public catalog', () => get(anon, 'products/old'));
  await deny('public catalog changes', () => edit(owner, 'products/old', { price: 1 }));
  for (const [label, db] of Object.entries({ owner, admin })) {
    for (const ref of [receipt, sub]) {
      await deny(label + ' read ' + ref, () => get(db, ref));
      await deny(label + ' update ' + ref, () => edit(db, ref, { uid: 'other' }));
      await deny(label + ' delete ' + ref, () => remove(db, ref));
    }
    await deny(label + ' request create', () => put(db, 'projectCreateRequests/new', {}));
    await deny(label + ' request list', () => list(db, 'projectCreateRequests'));
  }
  await deny('anonymous billing read', () => get(anon, sub));
  await deny('billing enumeration', () => list(owner, 'vivaBilling/live/subscriptions'));
  await deny('billing create', () => put(owner, 'vivaBilling/live/subscriptions/new', payment('basic', 'PRO')));
  for (const kind of ['payments', 'orders', 'attempts']) {
    const ref = 'vivaBilling/live/' + kind + '/record';
    await deny(kind + ' read', () => get(owner, ref));
    await deny(kind + ' change', () => edit(owner, ref, { uid: 'other' }));
  }
  await deny('demo billing write', () => put(owner, 'vivaBilling/demo/payments/record', {}));
  await deny('root billing write', () => put(owner, 'vivaBilling/live', {}));
});
