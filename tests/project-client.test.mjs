import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createProject, previousAccess, projectRequest, projectError } from '../src/projects.ts';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const fields = { fullName: '  Test  ', afm: '', ocwNumber: '  TEST  ' };
const user = { uid: 'user', emailVerified: true, getIdToken: async () => 'synthetic-token' };
const result = { projectId: randomUUID(), count: 5, month: '2026-12', plan: 'BASIC' };
const current = () => true;

test('the legacy access check trusts only a valid server result, never sends client roles or plans', async t => {
  let answer = { plan: null, review: true };
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(answer));
  assert.deepEqual(await previousAccess(user, current), answer);
  assert.deepEqual(JSON.parse(mock.mock.calls[0].arguments[1].body), { action: 'access' });
  for (const bad of [{ plan: 'PRO', review: true }, { plan: 'other', review: false }, {}, { plan: 'BASIC' }]) {
    answer = bad;
    await assert.rejects(previousAccess(user, current), /unavailable/);
  }
});

test('a project retry is bound to the exact account and trimmed form', () => {
  const request = projectRequest(user.uid, fields);
  assert.equal(projectRequest(user.uid, { ...fields, fullName: 'Test' }, request), request);
  assert.notEqual(projectRequest('other', fields, request).requestId, request.requestId);
  for (const change of [{ fullName: 'B' }, { afm: '123456789' }, { ocwNumber: '' }]) {
    assert.notEqual(projectRequest(user.uid, { ...fields, ...change }, request).requestId, request.requestId);
  }
  for (const bad of [{ fullName: '  ' }, { fullName: 'x'.repeat(200) }, { afm: '123' }, { ocwNumber: 'x'.repeat(50) }]) {
    assert.throws(() => projectRequest(user.uid, { ...fields, ...bad }), /invalid/);
  }
});

test('same-origin request sends only user input and idempotency key and rejects redirects', async t => {
  const request = { ...projectRequest(user.uid, fields), ownerUid: 'other', plan: 'PRO', count: 0 };
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  assert.deepEqual(await createProject(user, request, current), result);
  const [url, options] = mock.mock.calls[0].arguments;
  assert.equal(url, '/.netlify/functions/projects');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.referrerPolicy, 'strict-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.deepEqual(JSON.parse(options.body), { requestId: request.requestId, fullName: 'Test', afm: '', ocwNumber: 'TEST' });
});

test('session changes while acquiring a token or awaiting a reply cannot open a case', async t => {
  const request = projectRequest(user.uid, fields);
  let live = true;
  const mock = t.mock.method(globalThis, 'fetch', async () => { live = false; return Response.json(result); });
  await assert.rejects(createProject({ ...user, emailVerified: false }, request, current), /unauthorized/);
  await assert.rejects(createProject({ ...user, uid: 'other' }, request, current), /unauthorized/);
  const stale = { ...user, getIdToken: async () => { live = false; return 'expired'; } };
  await assert.rejects(createProject(stale, request, () => live), /unauthorized/);
  assert.equal(mock.mock.callCount(), 0);
  live = true;
  await assert.rejects(createProject(user, request, () => live), /unauthorized/);
  assert.equal(mock.mock.callCount(), 1);
});

test('invalid success and unexpected backend details stay out of the workspace and errors', async t => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const request = projectRequest(user.uid, fields);
  for (const faulty of [{ count: -1 }, { count: 1.5 }, { projectId: '../other' }, { plan: 'other' }, { month: '2026-13' }]) {
    response = Response.json({ ...result, ...faulty });
    await assert.rejects(createProject(user, request, current), /unavailable/);
  }
  response = new Response('<html>unavailable</html>');
  await assert.rejects(createProject(user, request, current), /unavailable/);
  response = Response.json({ error: 'private-details' }, { status: 503 });
  await assert.rejects(createProject(user, request, current), /unavailable/);
  assert.doesNotMatch(projectError(new Error('private-details')), /private-details/);
  response = Response.json({ error: 'limit' }, { status: 409 });
  await assert.rejects(createProject(user, request, current), e => projectError(e).includes('όριο'));
});

for (const prefix of ['', 'exo-match-app/']) {
  const app = read(prefix + 'src/App.tsx');
  const label = prefix || 'root';
  test(label + ' uses one form for both entry points, server creation and update-only autosave', () => {
    assert.equal(read(prefix + 'src/projects.ts'), read('src/projects.ts'));
    assert.equal(app.match(/onClick=\{showProjectForm\}/g)?.length, 2);
    assert.doesNotMatch(app, /\b(setDoc|addDoc)\(|localStorage\.(getItem|setItem)\('exoMatchPro_activeProjectId'/);
    assert.match(app, /updateDoc\(doc\(db, 'projects', activeProjectId\), payload\)/);
    assert.match(app, /onSnapshot\(doc\(db, 'user_usage', workspaceUser.uid\)/);
    assert.doesNotMatch(app.slice(app.indexOf('  const showProjectForm ='), app.indexOf('  const closeProjectForm =')), /usageCount/);
    assert.match(app, /usage\.month === new Date\(\)\.toISOString\(\)\.slice\(0, 7\)/);
  });

  test(label + ' ignores double submit, reuses the request on lost reply and opens only the confirmed owner document', async () => {
    const logic = app.slice(app.indexOf('  const handleCreateProject ='), app.indexOf('  const confirmDeleteProject ='));
    const requests = [], opened = [], errors = [];
    let owner = 'other';
    const deps = {
      auth: { currentUser: user }, workspaceUser: user, authStatus: 'AUTHORIZED',
      newFullName: fields.fullName, newAfm: fields.afm, newOcwNumber: fields.ocwNumber,
      pendingProject: { current: null }, creatingProject: { current: null }, projectRequest, projectError,
      createProject: async (_, req) => {
        requests.push(req);
        if (requests.length === 1) throw new Error('private-details');
        return result;
      },
      db: {}, doc: (_, collection, id) => ({ collection, id }),
      getDocFromServer: async ref => ({
        id: ref.id, exists: () => true, data: () => ({ ownerUid: owner, listA: ['existing'] }),
      }),
      openProject: p => opened.push(p), setCreateError: e => errors.push(e),
      setIsCreatingCase() {}, setUserPlan() {}, setUsage() {}, setProjects() {}, setNewFullName() {},
      setNewAfm() {}, setNewOcwNumber() {}, setAfmError() {}, setIsModalOpen() {},
    };
    const submit = new Function(...Object.keys(deps), stripTypeScriptTypes(logic) + '\nreturn handleCreateProject;')(...Object.values(deps));
    const event = { preventDefault() {} };
    await Promise.all([submit(event), submit(event)]);
    assert.equal(requests.length, 1);
    assert.doesNotMatch(errors.at(-1), /private-details/);
    await submit(event);
    assert.equal(opened.length, 0);
    owner = user.uid;
    await submit(event);
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map(r => r.requestId)).size, 1);
    assert.deepEqual(opened, [{ id: result.projectId, ownerUid: user.uid, listA: ['existing'] }]);
    assert.equal(deps.pendingProject.current, null);
  });
}
