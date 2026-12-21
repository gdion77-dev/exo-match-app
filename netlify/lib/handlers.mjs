import { BillingError } from './billing.mjs';
import { parseVivaJson } from './viva.mjs';
import { isId, isOrderCode } from './plans.mjs';
import { settings, connect } from './runtime.mjs';

const disabled = { environment: 'off', active: false, plan: null, until: null,
  autoRenew: false, pending: false, review: false, canCheckout: false };
function respond(data, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
}
function fail(error) {
  if (error instanceof BillingError) return respond({ error: error.message }, error.status);
  return respond({ error: 'unavailable' }, 503);
}
async function readJson(req, webhook = false) {
  const max = webhook ? 65536 : 2048;
  if (!/^application\/json(?:;|$)/i.test(req.headers.get('content-type') || '') ||
    Number(req.headers.get('content-length')) > max) throw new BillingError('invalid', 400);
  const raw = await req.text();
  try {
    if (raw.length <= max) {
      const value = webhook ? parseVivaJson(raw) : JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
  } catch { /* Do not return or log request fragments. */ }
  throw new BillingError('invalid', 400);
}

export async function account(req, context, env = process.env, open = connect) {
  try {
    if (req.method !== 'POST') return respond({ error: 'invalid' }, 405);
    const input = await readJson(req);
    const config = settings(env, context);
    if (!config) return input.action === 'status' ? respond(disabled) : respond({ error: 'unavailable' }, 503);
    if (new URL(req.url).origin !== config.origin ||
        (req.headers.has('origin') && req.headers.get('origin') !== config.origin)) {
      return respond({ error: 'invalid' }, 403);
    }
    const match = /^Bearer ([^\s]+)$/.exec(req.headers.get('authorization') || '');
    if (!match) return respond({ error: 'unauthorized' }, 401);
    const { verify, billing } = await open(config);
    let user;
    try { user = await verify(match[1]); }
    catch { return respond({ error: 'unauthorized' }, 401); }
    if (!user?.uid || user.email_verified !== true || !user.email) return respond({ error: 'unauthorized' }, 403);
    const { uid } = user;
    const show = result => respond({ ...result, canCheckout: result.canCheckout && config.renewals });
    switch (input.action) {
      case 'status':
        return show(await billing.status(uid));
      case 'checkout':
        if (!config.renewals) return respond({ error: 'unavailable' }, 503);
        if (['info@bizboost.gr', 'gdion77@gmail.com'].includes(user.email)) return respond({ error: 'legacy' }, 409);
        return respond(await billing.checkout(uid, input));
      case 'confirm':
        if (!isOrderCode(input.orderCode) || !isId(input.transactionId)) return respond({ error: 'invalid' }, 400);
        await billing.settle({ uid, transactionId: input.transactionId, orderCode: input.orderCode });
        return show(await billing.status(uid));
      case 'cancel':
        return show(await billing.cancel(uid));
      default:
        return respond({ error: 'invalid' }, 400);
    }
  } catch (error) { return fail(error); }
}

export async function webhook(req, context, env = process.env, open = connect) {
  try {
    const config = settings(env, context);
    if (!config || new URL(req.url).origin !== config.origin) return respond({}, 404);
    // Viva URL registration challenge only. This key is not proof of a payment.
    if (req.method === 'GET' && config.setup) return respond({ Key: config.webhookKey });
    if (req.method !== 'POST') return respond({}, 405);
    const { EventTypeId: event, EventData: data } = await readJson(req, true);
    if (![1796,1797].includes(event)) return respond({ received: true });
    if (!data || !isId(data.MerchantId) ||
      data.MerchantId.toLowerCase() !== config.provider.merchantId.toLowerCase() ||
      String(data.SourceCode) !== config.provider.sourceCode) return respond({}, 403);
    const { billing } = await open(config);
    if (event === 1797) {
      await billing.reversal(data.ParentId);
    } else {
      // The reference is random and must exist locally before any Viva lookup.
      await billing.settle({ transactionId: data.TransactionId, reference: data.MerchantTrns });
    }
    return respond({ received: true });
  } catch (error) { return fail(error); }
}
