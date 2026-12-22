import { BlockList, isIP } from 'node:net';
import { BillingError } from './billing.mjs';
import { parseVivaJson, retrieveWebhookKey } from './viva.mjs';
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

// https://developer.viva.com/webhooks-for-payments/#whitelist-the-viva-addresses
// Only Netlify's connection metadata is trusted. Never use forwarded headers.
const allowed = { live: new BlockList(), demo: new BlockList() };
for (const ip of ['51.138.37.238', '20.54.89.16', '4.223.76.50']) allowed.live.addAddress(ip);
for (const network of ['40.127.253.112', '51.105.129.192', '51.12.157.0']) allowed.live.addSubnet(network, 28);
for (const ip of ['20.50.240.57', '40.74.20.78', '195.167.87.181', '195.167.87.180', '20.13.195.185', '135.225.16.50']) {
  allowed.demo.addAddress(ip);
}

export async function webhook(req, context, env = process.env, open = connect, getKey = retrieveWebhookKey) {
  try {
    const config = settings(env, context);
    if (!config || new URL(req.url).origin !== config.origin) return respond({}, 404);
    const ip = context?.ip;
    const version = typeof ip === 'string' && isIP(ip);
    if (!version || !allowed[config.environment].check(ip, version === 6 ? 'ipv6' : 'ipv4')) return respond({}, 403);
    // Viva URL verification only. The challenge cannot authorize a payment.
    if (req.method === 'GET' && config.setup) return respond({ Key: await getKey(config.provider) });
    if (req.method !== 'POST') return respond({}, 405);
    const { EventTypeId: event, EventData: data } = await readJson(req, true);
    if (![1796,1797].includes(event)) return respond({ received: true });
    if (!data || !isId(data.MerchantId) ||
      data.MerchantId.toLowerCase() !== config.provider.merchantId.toLowerCase() ||
      data.SourceCode == null || !['string', 'number'].includes(typeof data.SourceCode)) return respond({}, 403);
    // The same Viva business also collects for other sites. Acknowledge unrelated
    // events without touching Firestore or causing another day of retries.
    const source = String(data.SourceCode);
    // Viva's reversal example uses "Default". Only a locally known parent
    // can trigger verification. A different numbered source is never ours.
    const defaultReversal = event === 1797 && source === 'Default' && isId(data.ParentId);
    if (!defaultReversal && source !== config.provider.sourceCode) return respond({ received: true });
    if (event === 1797 && (!isId(data.ParentId) || !isId(data.TransactionId) ||
      data.ParentId.toLowerCase() === data.TransactionId.toLowerCase())) {
      return respond({}, 400);
    }
    const { billing } = await open(config);
    if (event === 1797) {
      if (defaultReversal) {
        await billing.reversal(data.ParentId, { defaultSource: true, orderCode: data.OrderCode });
      } else {
        await billing.reversal(data.ParentId);
      }
    } else {
      // The reference is random and must exist locally before any Viva lookup.
      await billing.settle({ transactionId: data.TransactionId, reference: data.MerchantTrns });
    }
    return respond({ received: true });
  } catch (error) { return fail(error); }
}
