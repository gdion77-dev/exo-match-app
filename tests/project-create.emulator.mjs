// Disposable Auth and Firestore emulators only. No payment client or real credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProject, previousAccess } from '../netlify/lib/projects.mjs';
import { projectsHandler } from '../netlify/lib/project-handler.mjs';

const projectId = 'demo-exomatch-local';
const skip = !process.env.FIRESTORE_EMULATOR_HOST && process.env.NODE_TEST_CONTEXT
  ? 'requires isolated Auth and Firestore emulators' : false;
const makeBody = () => ({ requestId: randomUUID(), fullName: 'Synthetic Case', afm: '', ocwNumber: '' });

test('server-side case creation on disposable Firebase emulators', { skip }, async t => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8873');
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9194');
  assert.equal(process.env.GCLOUD_PROJECT, projectId);
  assert(!process.env.GOOGLE_APPLICATION_CREDENTIALS && !process.env.FIREBASE_TOKEN);
  const { initializeApp, deleteApp } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');
  const { getFirestore } = await import('firebase-admin/firestore');
  const app = initializeApp({ projectId }, 'project-tests');
  t.after(() => deleteApp(app));
  const db = getFirestore(app);
  const auth = getAuth(app);
  const month = new Date().toISOString().slice(0, 7);
  const paid = (uid, plan = 'BASIC', until = Date.now() + 86400000) =>
    db.doc('vivaBilling/live/subscriptions/' + uid).set({ uid, plan, until, autoRenew: false });
  const account = () => ({ uid: randomUUID(), email_verified: true, email: 'fixture@example.test' });
  const read = async path => (await db.doc(path).get()).data();
  const projects = async uid => (await db.collection('projects').where('ownerUid', '==', uid).get()).docs;
  const create = (user, body = makeBody(), options = {}) =>
    createProject({ db, user, body, allowLive: true, ...options });
  const denied = code => e => e.message === code;

  await t.test('real emulator sign-in, verified identity, disabled account and replay', async () => {
    const email = randomUUID() + '@example.test';
    const password = randomUUID();
    const { uid } = await auth.createUser({ email, password });
    const signIn = async () => {
      const r = await fetch('http://127.0.0.1:9194/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).idToken;
    };
    const body = makeBody();
    const send = async (token, input = body) => {
      const origin = 'https://match.exosuite.gr';
      const req = new Request(origin + '/.netlify/functions/projects', {
        method: 'POST', headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      return projectsHandler(req, {}, { VIVA_ENV: 'off' }, async () => ({ db, auth }));
    };
    await db.doc('Admin/' + uid).set({ status: 'active' });
    assert.equal((await send(await signIn())).status, 403);
    await auth.updateUser(uid, { emailVerified: true });
    const token = await signIn();
    const prior = await send(token, { action: 'access' });
    assert.deepEqual(await prior.json(), { plan: 'PRO', review: false });
    assert.equal((await projects(uid)).length, 0);
    assert.equal(await read('user_usage/' + uid), undefined);
    const first = await send(token);
    assert.equal(first.status, 200);
    const result = await first.json();
    assert.equal(result.plan, 'PRO');
    assert.equal(result.count, 1);
    assert.deepEqual(await (await send(token)).json(), result);
    assert.equal((await read('projects/' + result.projectId)).ownerUid, uid);
    await auth.updateUser(uid, { disabled: true });
    assert.equal((await send(token)).status, 401);
    assert.equal((await projects(uid)).length, 1);
  });

  await t.test('unpaid, expired, wrong owner, disabled live mode and demo cannot write anything', async () => {
    const user = account();
    const uid = user.uid;
    await db.doc('vivaBilling/demo/subscriptions/' + uid).set({ uid, plan: 'PRO', until: Date.now() + 60000 });
    await db.doc('users/' + uid).set({ role: 'admin', plan: 'PRO' });
    await assert.rejects(create(user), denied('subscription'));
    await paid(uid, 'PRO', Date.now() - 1);
    await assert.rejects(create(user), denied('subscription'));
    await paid(uid);
    await assert.rejects(create(user, makeBody(), { allowLive: false }), denied('subscription'));
    await db.doc('vivaBilling/live/subscriptions/' + uid).update({ uid: 'other' });
    await assert.rejects(create(user), denied('subscription'));
    assert.equal((await projects(uid)).length, 0);
    assert.equal(await read('user_usage/' + uid), undefined);
    assert.equal(await read('projectCreateRequests/' + uid), undefined);
  });

  await t.test('two concurrent requests for the last Basic slot commit exactly once', async () => {
    const user = account();
    const { uid } = user;
    await paid(uid);
    await db.doc('user_usage/' + uid).set({ month, count: 4 });
    const results = await Promise.allSettled([create(user), create(user)]);
    assert.deepEqual(results.filter(r => r.status === 'fulfilled').map(r => r.value.count), [5]);
    assert.deepEqual(results.filter(r => r.status === 'rejected').map(r => r.reason.message), ['limit']);
    assert.equal((await projects(uid)).length, 1);
    assert.deepEqual(await read('user_usage/' + uid), { month, count: 5 });
    assert.equal((await db.collection('projectCreateRequests/' + uid + '/requests').get()).size, 1);
    await assert.rejects(create(user), denied('limit'));
  });

  await t.test('simultaneous duplicate, replay, altered payload, deletion and stale mirror', async () => {
    const user = account();
    const { uid } = user;
    const body = makeBody();
    await paid(uid);
    const [one, two] = await Promise.all([create(user, body), create(user, body)]);
    assert.deepEqual(one, two);
    assert.equal(one.count, 1);
    assert.equal((await projects(uid)).length, 1);
    assert.deepEqual(await create(user, body), one);
    await assert.rejects(create(user, { ...body, fullName: 'Different' }), denied('conflict'));
    await db.doc('projects/' + one.projectId).delete();
    await assert.rejects(create(user, body), denied('conflict'));
    await db.doc('user_usage/' + uid).set({ month, count: 0 });
    assert.equal((await create(user)).count, 2);
    assert.equal((await projects(uid)).length, 1);
    const other = account();
    await paid(other.uid);
    assert.notEqual((await create(other, body)).projectId, one.projectId);
  });

  await t.test('first use reconciles surviving cases via server createTime, even with no previous counter', async () => {
    const user = account();
    await paid(user.uid);
    const batch = db.batch();
    for (let i = 0; i < 5; i++) {
      batch.create(db.collection('projects').doc(), { ownerUid: user.uid, createdAt: '2000-01-01' });
    }
    await batch.commit();
    await assert.rejects(create(user), denied('limit'));
    assert.equal((await projects(user.uid)).length, 5);
    assert.deepEqual(await read('user_usage/' + user.uid), { month, count: 5 });
    await (await projects(user.uid))[0].ref.delete();
    await assert.rejects(create(user), denied('limit'));
    assert.equal((await projects(user.uid)).length, 4);
    await paid(user.uid, 'PRO');
    assert.equal((await create(user)).count, 6);
  });

  await t.test('malformed or future usage fails safely, old month resets, a paid cancellation keeps its term', async () => {
    const user = account();
    const ref = db.doc('user_usage/' + user.uid);
    await paid(user.uid);
    for (const bad of [{ month, count: -1 }, { month, count: 2.5 }, { month: '9999-12', count: 0 }]) {
      await ref.set(bad);
      await assert.rejects(create(user), denied('usage'));
      assert.deepEqual((await ref.get()).data(), bad);
    }
    assert.equal((await projects(user.uid)).length, 0);
    await ref.set({ month: '2000-01', count: 5 });
    const result = await create(user);
    assert.equal(result.count, 1);
    assert.equal(result.plan, 'BASIC');
    assert.equal(result.month, month);
    await paid(user.uid, 'BASIC', Date.now() - 1);
    await assert.rejects(create(user), denied('subscription'));
  });

  await t.test('legacy status-only access, expiry, grants and month boundary without payment configuration', async () => {
    const user = account();
    const legacy = db.doc('customers/' + user.uid + '/subscriptions/former');
    await legacy.set({ status: 'active', role: 'basic' });
    const at = Date.UTC(2032, 0, 31, 23, 59, 59);
    const make = time => create(user, makeBody(), { allowLive: false, now: () => time });
    assert.equal((await make(at)).plan, 'BASIC');
    assert.equal((await make(at)).count, 2);
    assert.equal((await make(at + 1000)).count, 1);
    await legacy.set({ status: 'trialing', role: 'pro', trial_end: new Date(at + 2000) });
    assert.equal((await make(at + 1000)).plan, 'PRO');
    await assert.rejects(make(at + 2000), denied('subscription'));
    assert.deepEqual(await previousAccess(db, user, () => at + 2000), { plan: null, review: true });
    await db.doc('Admin/' + user.uid).set({ status: 'active' });
    assert.equal((await make(at + 2000)).plan, 'PRO');
  });
});
