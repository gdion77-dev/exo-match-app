import { createHash, randomUUID } from 'node:crypto';

const BASIC_LIMIT = 5;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const displayDate = new Intl.DateTimeFormat('el-GR', { timeZone: 'Europe/Athens' });
const monthOf = time => new Date(time).toISOString().slice(0, 7);

export class ProjectError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

function requireThat(condition, code = 'invalid', status = 400) {
  if (!condition) throw new ProjectError(code, status);
}

export function checkedIdentity(user) {
  const uid = user?.uid;
  requireThat(typeof uid === 'string' && uid.length > 0 && uid.length <= 128 &&
    !uid.includes('/') && uid !== '.' && uid !== '..' && !/^__.*__$/.test(uid) &&
    user.email_verified === true && typeof user.email === 'string' && user.email.length > 0,
    'unauthorized', 403);
  return { uid, email: user.email };
}

function text(value, max) {
  requireThat(typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value));
  value = value.trim();
  requireThat(value.length <= max);
  return value;
}

function fields(body) {
  requireThat(body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).length === 4 && typeof body.requestId === 'string' && UUID.test(body.requestId));
  const fullName = text(body.fullName, 199);
  const afm = text(body.afm, 9);
  const ocwNumber = text(body.ocwNumber, 49);
  requireThat(fullName.length > 0 && (!afm || /^\d{9}$/.test(afm)));
  return { fullName, afm: afm || '-', ocwNumber: ocwNumber || '-' };
}

// Legacy periods may be Firestore timestamps, Unix seconds, milliseconds or ISO dates.
// Missing dates on historic status-only grants are different from malformed dates.
function instant(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (Number.isSafeInteger(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return Date.parse(value);
  return NaN;
}

function current(record, now) {
  if (record.current_period_start != null && !(instant(record.current_period_start) <= now)) return false;
  return [record.current_period_end, record.ended_at, record.expiresAt, record.until,
    record.status === 'trialing' ? record.trial_end : null]
    .every(end => end == null || instant(end) > now);
}

function priorPlan({ email }, { grant, legacy }, now) {
  if (email === 'info@bizboost.gr' || email === 'gdion77@gmail.com' ||
      (grant?.status === 'active' && current(grant, now))) return 'PRO';
  const active = legacy.filter(s =>
    ['tracking', 'active', 'trialing'].includes(s.status) && current(s, now));
  if (active.length) return active.some(s => String(s.role).toLowerCase() === 'pro') ? 'PRO' : 'BASIC';
  return null;
}

function readPrior(db, reader, uid) {
  const grant = db.collection('Admin').doc(uid);
  const legacy = db.collection('customers').doc(uid).collection('subscriptions')
    .where('status', 'in', ['tracking', 'active', 'trialing']);
  return Promise.all([reader(grant), reader(legacy)]).then(([access, subscriptions]) => ({
    grant: access.data(), legacy: subscriptions.docs.map(doc => doc.data()),
  }));
}

// Share the server's entitlement policy across the sign-in screen and creation.
// Checkout stays on hold if a status-only billing check conflicts with a dated record.
export async function previousAccess(db, identity, now = Date.now) {
  const records = await readPrior(db, ref => ref.get(), identity.uid);
  const plan = priorPlan(identity, records, now());
  return { plan, review: !plan && (records.grant?.status === 'active' || records.legacy.length > 0) };
}

export function resolvePlan(identity, records, now) {
  const prior = priorPlan(identity, records, now);
  if (prior) return prior;
  const { paid } = records;
  // A cancelled renewal still has a paid term. Neither demo nor pending orders grant access.
  if (paid?.uid === identity.uid && ['BASIC', 'PRO'].includes(paid.plan) &&
      Number.isSafeInteger(paid.until) && paid.until > now) return paid.plan;
  throw new ProjectError('subscription', 403);
}

function usageCount(data, month) {
  if (!data) return 0;
  requireThat(typeof data.month === 'string' && MONTH.test(data.month) && data.month <= month &&
    Number.isSafeInteger(data.count) && data.count >= 0 && data.count < Number.MAX_SAFE_INTEGER,
    'usage', 409);
  return data.month === month ? data.count : 0;
}

// Only the first server-side creation for an account needs to reconcile the old browser counter.
// An empty projection reads document creation times without fetching case contents.
async function previousCount(tx, db, uid, month, usage, checkpoint) {
  if (checkpoint) return usageCount(checkpoint, month);
  const count = usageCount(usage, month);
  const existing = await tx.get(db.collection('projects').where('ownerUid', '==', uid).select());
  const inMonth = existing.docs.filter(doc => monthOf(doc.createTime.toMillis()) === month).length;
  return Math.max(count, inMonth);
}

// The SDK retries contention internally. A lock timeout can leave that retry
// pointing to an expired transaction. Reopen once, with the same receipt and ID.
// Never retry a business rejection, malformed input or a general database error.
export async function commitProject(db, write) {
  const started = performance.now();
  try {
    return await db.runTransaction(write);
  } catch (error) {
    const closed = error?.code === 3 && error?.details === 'Transaction is invalid or closed.';
    if ((!closed && error?.code !== 10) || performance.now() - started > 16000) throw error;
    return db.runTransaction(write, { maxAttempts: 2 });
  }
}

export async function createProject({ db, user, body, allowLive, now = Date.now }) {
  const identity = checkedIdentity(user);
  const { uid } = identity;
  const details = fields(body);
  const key = body.requestId.toLowerCase();
  const projectId = randomUUID();
  const counter = db.collection('projectCreateRequests').doc(uid);
  const receipt = counter.collection('requests').doc(key);
  const usage = db.collection('user_usage').doc(uid);
  const projects = db.collection('projects');
  // No second copy of names, taxpayer numbers or file references in the request log.
  const digest = createHash('sha256').update(JSON.stringify([uid, key, details])).digest('hex');
  const result = await commitProject(db, async tx => {
    const [checkpoint, prior] = await tx.getAll(counter, receipt);
    const records = await readPrior(db, ref => tx.get(ref), uid);
    const paid = allowLive === true
      ? (await tx.get(db.doc('vivaBilling/live/subscriptions/' + uid))).data() : null;
    const at = now();
    const month = monthOf(at);
    const plan = resolvePlan(identity, { ...records, paid }, at);
    const count = await previousCount(tx, db, uid, month,
      checkpoint.exists ? null : (await tx.get(usage)).data(), checkpoint.data());

    if (prior.exists) {
      const record = prior.data();
      requireThat(record.digest === digest && UUID.test(record.projectId), 'conflict', 409);
      const project = await tx.get(projects.doc(record.projectId));
      requireThat(project.data()?.ownerUid === uid, 'conflict', 409);
      return { projectId: record.projectId, count, month, plan };
    }
    if (plan === 'BASIC' && count >= BASIC_LIMIT) {
      // Preserve the initial observed count even if the user later deletes an old case.
      if (!checkpoint.exists) {
        tx.create(counter, { month, count });
        tx.set(usage, { month, count }, { merge: true });
      }
      return null;
    }
    const next = { month, count: count + 1 };
    tx.create(projects.doc(projectId), {
      id: projectId, ownerUid: uid, ...details, createdAt: new Date(at).toISOString(),
      date: displayDate.format(at), listA: [], listB: [], listC: [], listD: [], manualMatches: {},
    });
    tx.create(receipt, { projectId, digest });
    tx.set(counter, next);
    tx.set(usage, next, { merge: true });
    return { projectId, ...next, plan };
  });
  requireThat(result, 'limit', 409);
  return result;
}
