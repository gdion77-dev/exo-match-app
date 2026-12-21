import { randomUUID } from 'node:crypto';
import { CONSENT_VERSION, PRICE_CENTS, isId } from './plans.mjs';

const DAY = 86_400_000;
const validId = id => isId(id) && id !== '00000000-0000-0000-0000-000000000000';

function eligible(sub, uid, now) {
  return sub.uid === uid && sub.autoRenew === true && sub.review === false && sub.pendingRenewal === null &&
    (sub.plan === 'BASIC' || sub.plan === 'PRO') && sub.amountCents === PRICE_CENTS[sub.plan] &&
    sub.consentVersion === CONSENT_VERSION && Number.isSafeInteger(sub.consentAt) &&
    sub.consentAt > 0 && sub.consentAt < sub.until &&
    validId(sub.initialTransactionId) &&
    Number.isInteger(sub.anchorDay) && sub.anchorDay >= 1 && sub.anchorDay <= 31 &&
    Number.isSafeInteger(sub.until) && sub.until === sub.dueAt && now - sub.until <= DAY;
}

// The committed reservation is the cutoff for cancelling this particular charge.
// Firestore may run the callback repeatedly. Never contact Viva inside it.
async function reserve(scope, ref, now, deadline, canRenew) {
  const accountEligible = await canRenew(ref.id);
  const reference = randomUUID();
  const attempt = scope.collection('attempts').doc(reference);
  return scope.firestore.runTransaction(async tx => {
    const sub = (await tx.get(ref)).data();
    const at = now();
    if (!sub || !(sub.dueAt > 0 && sub.dueAt <= at) || performance.now() >= deadline) return 'skipped';
    if (sub.autoRenew === false) {
      tx.update(ref, { dueAt: null });
      return 'skipped';
    }
    // Missing consent, a changed price, a previous unresolved payment or an
    // overdue backlog require review. Do not silently collect arrears.
    if (accountEligible !== true || !eligible(sub, ref.id, at)) {
      tx.update(ref, { dueAt: null, review: true });
      return 'review';
    }
    const order = {
      kind: 'renewal', uid: sub.uid, plan: sub.plan, amountCents: sub.amountCents,
      initialTransactionId: sub.initialTransactionId, periodStart: sub.until,
      createdAt: at, state: 'pending', reference,
    };
    tx.create(attempt, order);
    tx.update(ref, { dueAt: null, pendingRenewal: reference });
    return { attempt, order };
  }, { maxAttempts: 3 });
}

async function renew({ scope, viva, settle, canRenew, now, deadline }, ref) {
  const reserved = await reserve(scope, ref, now, deadline, canRenew);
  if (typeof reserved === 'string') return reserved;
  const { attempt, order } = reserved;
  const { reference, initialTransactionId, amountCents } = order;
  try {
    if (performance.now() >= deadline) throw new Error('Scheduling window closed');
    const { transactionId } = await viva.chargeRecurring({
      initialTransactionId, amountCents, reference,
      description: 'ExoMatch ' + order.plan + ' – Μηνιαία ανανέωση',
    });
    if (!validId(transactionId) || transactionId.toLowerCase() === initialTransactionId.toLowerCase()) {
      throw new Error('Invalid transaction identifier');
    }
    // A verified webhook may have won the race. Never replace settlement state.
    await scope.firestore.runTransaction(async tx => {
      const current = (await tx.get(attempt)).data();
      if (current.transactionId && current.transactionId !== transactionId) {
        throw new Error('Conflicting transaction identifier');
      }
      if (!current.transactionId) tx.update(attempt, { transactionId });
    }, { maxAttempts: 3 });
    await settle({ transactionId, reference });
    return 'settled';
  } catch {
    // A timeout is not proof of failure. Keep the reservation indefinitely,
    // even if recording the review flag fails. Reconcile via webhook/manual review.
    return scope.firestore.runTransaction(async tx => {
      const sub = (await tx.get(ref)).data();
      if (sub?.pendingRenewal !== reference) return 'skipped';
      tx.update(ref, { dueAt: null, review: true });
      return 'review';
    }, { maxAttempts: 3 });
  }
}

export async function runRenewals({ scope, viva, settle, canRenew, now = Date.now, limit = 20 }) {
  if (typeof canRenew !== 'function' || typeof settle !== 'function' || typeof viva?.chargeRecurring !== 'function') {
    throw new Error('Renewal processing unavailable');
  }
  // Leave most of the scheduled invocation for in-flight payment verification.
  const deadline = performance.now() + 6_000;
  const result = { processed: 0, settled: 0, review: 0, skipped: 0, failed: 0 };
  const due = await scope.collection('subscriptions')
    .where('dueAt', '>', 0).where('dueAt', '<=', now())
    .orderBy('dueAt').limit(limit).get();
  const pending = due.docs.values();
  async function worker() {
    while (performance.now() < deadline) {
      const item = pending.next();
      if (item.done) return;
      result.processed++;
      try {
        const status = await renew({ scope, viva, settle, canRenew, now, deadline }, item.value.ref);
        result[status]++;
      } catch {
        // An unavailable subscription must not interrupt unrelated renewals.
        result.failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, due.docs.length) }, worker));
  return result;
}
