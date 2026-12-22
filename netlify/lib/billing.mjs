import { randomUUID } from 'node:crypto';
import { CONSENT_VERSION, PRICE_CENTS, isId, isOrderCode, nextMonth } from './plans.mjs';

export class BillingError extends Error {
  constructor(code, status = 409) { super(code); this.status = status; }
}
function requireThat(condition, code = 'invalid', status = 400) {
  if (!condition) throw new BillingError(code, status);
}
const ORDER_LIFETIME = 1800_000;
const isPlan = plan => typeof plan === 'string' && Object.hasOwn(PRICE_CENTS, plan);
const validUid = uid => typeof uid === 'string' && uid.length > 0 && uid.length <= 128 &&
  !uid.includes('/') && !['.', '..'].includes(uid);

export function createBilling({ scope, viva, environment, now = Date.now, hasLegacy = async () => false }) {
  requireThat(['demo', 'live'].includes(environment) && scope && viva);
  const ref = (collection, key) => scope.collection(collection).doc(key);
  const transaction = fn => scope.firestore.runTransaction(fn);
  const subRef = uid => {
    requireThat(validUid(uid));
    return ref('subscriptions', uid);
  };

  async function status(uid) {
    const sub = (await subRef(uid).get()).data();
    const active = isPlan(sub?.plan) && sub.until > now();
    const pending = (!active && sub?.autoRenew === true && !sub.review) || !!sub?.pendingRenewal || (!!sub?.opening && sub.opening.until > now() && !sub.opening.orderCode);
    const review = !!sub?.review;
    return {
      environment, active, plan: isPlan(sub?.plan) ? sub.plan : null,
      until: sub?.until || null, autoRenew: sub?.autoRenew === true, review, pending,
      canCheckout: !active && !pending && !review && !sub?.autoRenew && !(await hasLegacy(uid)),
    };
  }

  async function cancel(uid) {
    const doc = subRef(uid);
    await transaction(async tx => {
      const sub = (await tx.get(doc)).data();
      if (sub?.autoRenew) {
        // A charge already reserved may still settle. Do not revive consent on settlement.
        tx.update(doc, { autoRenew: false, dueAt: null, cancelledAt: now() });
      }
    });
    return status(uid);
  }

  async function checkout(uid, body) {
    const doc = subRef(uid);
    requireThat(body?.action === 'checkout' && isPlan(body.plan) && body.consent === true &&
      body.consentVersion === CONSENT_VERSION && Object.keys(body).length === 4);
    requireThat(!(await hasLegacy(uid)), 'legacy', 409);
    const { plan } = body;
    const amountCents = PRICE_CENTS[plan];
    const reference = randomUUID();
    const attempt = ref('attempts', reference);
    const existing = await transaction(async tx => {
      const sub = (await tx.get(doc)).data();
      const at = now();
      requireThat(!sub?.autoRenew && !(sub?.until > at), 'active', 409);
      requireThat(!sub?.review && !sub?.pendingRenewal, 'pending', 409);
      const opening = sub?.opening;
      if (opening && opening.until > at) {
        requireThat(opening.plan === plan && isOrderCode(opening.orderCode), 'busy', 409);
        return opening.orderCode;
      }
      tx.create(attempt, { reference, uid, kind: 'first', plan, amountCents, state: 'opening',
        consentVersion: CONSENT_VERSION, consentAt: at, createdAt: at });
      tx.set(doc, { uid, opening: { plan, reference, until: at + 60_000 } }, { mergeFields: ['uid','opening'] });
      return null;
    });
    if (existing) return { environment, checkoutUrl: viva.checkoutUrl(existing) };

    // An unrecorded order URL is never sent to the browser. The short lock expires on error.
    const { orderCode, checkoutUrl } = await viva.createOrder({
      amountCents, reference, description: 'ExoMatch ' + plan + ' – Μηνιαία συνδρομή',
    });
    requireThat(isOrderCode(orderCode));
    await transaction(async tx => {
      const sub = (await tx.get(doc)).data();
      requireThat(sub?.opening?.reference === reference && !sub.review && !sub.autoRenew, 'busy', 409);
      tx.create(ref('orders', orderCode), { uid, reference });
      tx.update(attempt, { orderCode, state: 'pending' });
      tx.update(doc, { opening: { plan, reference, orderCode, until: now() + ORDER_LIFETIME } });
    });
    return { environment, checkoutUrl };
  }

  // Both the authenticated redirect and the unauthenticated webhook are hints.
  // Only an authenticated Viva lookup against a server-created order can settle it.
  async function settle({ transactionId, reference, uid, orderCode }) {
    requireThat(isId(transactionId));
    transactionId = transactionId.toLowerCase();
    if (uid !== undefined) {
      requireThat(validUid(uid) && isOrderCode(orderCode));
      const known = (await ref('orders', orderCode).get()).data();
      requireThat(known?.uid === uid, 'invalid', 403);
      reference = known.reference;
    }
    requireThat(isId(reference));
    const attempt = ref('attempts', reference);
    const expected = (await attempt.get()).data();
    requireThat(expected && expected.reference === reference && isPlan(expected.plan) &&
      expected.amountCents === PRICE_CENTS[expected.plan] &&
      (!uid || expected.uid === uid) && (!orderCode || expected.orderCode === orderCode) &&
      (!expected.transactionId || expected.transactionId === transactionId));
    if (expected.state === 'paid' && expected.transactionId === transactionId) return;
    requireThat(expected.state === 'pending');
    const payment = await viva.retrieveTransaction(transactionId);
    requireThat(payment.paid === true && payment.transactionId === transactionId &&
      payment.statusId === 'F' && payment.transactionTypeId === 5 && payment.currencyCode === '978' &&
      payment.reference === reference && payment.amountCents === expected.amountCents &&
      isOrderCode(payment.orderCode), 'pending', 409);
    const first = expected.kind === 'first';
    if (first) {
      requireThat(expected.orderCode === payment.orderCode && !payment.parentId &&
        expected.consentVersion === CONSENT_VERSION && Number.isSafeInteger(expected.consentAt));
    } else {
      requireThat(expected.kind === 'renewal' && !uid && transactionId !== expected.initialTransactionId &&
        (!payment.parentId || payment.parentId === expected.initialTransactionId));
    }
    const doc = subRef(expected.uid);
    const receipt = ref('payments', transactionId);
    await transaction(async tx => {
      const current = (await tx.get(attempt)).data();
      const sub = (await tx.get(doc)).data();
      const prior = (await tx.get(receipt)).data();
      if (prior) {
        requireThat(prior.reference === reference && prior.uid === expected.uid);
        return;
      }
      requireThat(current?.state === 'pending' && (!current.transactionId || current.transactionId === transactionId));
      const at = now();
      const matches = first
        ? sub?.opening?.reference === reference && !sub.autoRenew && !(sub.until > at) && !sub.review
        : sub?.pendingRenewal === reference && sub.initialTransactionId === expected.initialTransactionId &&
          sub.until === expected.periodStart && sub.plan === expected.plan;
      // Preserve evidence of a late/conflicting payment without stacking mandates.
      const start = first ? at : expected.periodStart;
      const anchorDay = first ? new Date(start).getUTCDate() : sub?.anchorDay;
      const until = nextMonth(start, anchorDay);
      const paymentRecord = {
        uid: expected.uid, reference, plan: expected.plan, amountCents: expected.amountCents,
        orderCode: payment.orderCode, transactionId, verifiedAt: at, kind: expected.kind,
        initialTransactionId: first ? transactionId : expected.initialTransactionId,
      };
      tx.create(receipt, { ...paymentRecord, state: matches ? 'paid' : 'review' });
      tx.update(attempt, { state: 'paid', transactionId });
      if (!matches) {
        tx.set(doc, { review: true, conflictAt: at, autoRenew: false, dueAt: null }, { merge: true });
        return;
      }
      const autoRenew = first ? payment.recurring === true : sub.autoRenew === true;
      tx.set(doc, {
        uid: expected.uid, plan: expected.plan, amountCents: expected.amountCents,
        initialTransactionId: paymentRecord.initialTransactionId, lastTransactionId: transactionId,
        consentVersion: first ? expected.consentVersion : sub.consentVersion,
        consentAt: first ? expected.consentAt : sub.consentAt,
        cancelledAt: first ? null : sub.cancelledAt ?? null,
        anchorDay, until, autoRenew, dueAt: autoRenew ? until : null,
        review: first ? !autoRenew : !!(sub.reversedAt || sub.conflictAt), pendingRenewal: null, opening: null,
        reversedAt: first ? null : sub.reversedAt ?? null,
      });
    });
  }

  async function reversal(parentId, { defaultSource = false, orderCode } = {}) {
    requireThat(isId(parentId));
    parentId = parentId.toLowerCase();
    const receipt = ref('payments', parentId);
    const original = (await receipt.get()).data();
    if (!original && defaultSource) {
      // A renewal can carry a new order number that was never in orders.
      // Retry an early reversal for a known order or renewal. Ignore other apps.
      const knownOrder = isOrderCode(orderCode) && (await ref('orders', orderCode).get()).exists;
      if (!knownOrder) {
        const matches = await scope.collection('attempts')
          .where('transactionId', '==', parentId).limit(1).get();
        if (!matches.docs.length) return;
      }
    }
    requireThat(original, 'pending', 409);
    if (defaultSource) {
      requireThat(original.transactionId === parentId && original.orderCode === orderCode, 'pending', 409);
    }
    const payment = await viva.retrieveTransaction(parentId);
    requireThat(payment.transactionId === parentId && payment.orderCode === original.orderCode &&
      payment.currencyCode === '978' && payment.reference === original.reference &&
      payment.amountCents === original.amountCents &&
      ['X','R','M','MA','MI','MS','ML'].includes(payment.statusId), 'pending', 409);
    const doc = subRef(original.uid);
    await transaction(async tx => {
      const current = (await tx.get(receipt)).data();
      requireThat(current?.uid === original.uid && current.reference === original.reference &&
        current.orderCode === original.orderCode && current.transactionId === parentId, 'pending', 409);
      if (current.reversalStatus === payment.statusId && current.state === 'review') return;
      const sub = (await tx.get(doc)).data();
      tx.update(receipt, { state: 'review', reversalStatus: payment.statusId });
      if (sub?.initialTransactionId === original.initialTransactionId) {
        tx.update(doc, { review: true, reversedAt: sub.reversedAt ?? now(), autoRenew: false, dueAt: null });
      }
    });
  }

  return { checkout, status, cancel, settle, reversal };
}
