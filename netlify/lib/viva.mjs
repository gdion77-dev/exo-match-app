// Server-only Smart Checkout adapter. Never accept an API origin from callers.
const hosts = {
  demo: {
    auth: 'https://demo-accounts.vivapayments.com',
    api: 'https://demo-api.vivapayments.com',
    checkout: 'https://demo.vivapayments.com',
  },
  live: {
    auth: 'https://accounts.vivapayments.com',
    api: 'https://api.vivapayments.com',
    checkout: 'https://www.vivapayments.com',
  },
};

function requireValue(condition, code = 'VIVA_INVALID_RESPONSE') {
  if (!condition) throw new Error(code);
}

function uuid(value) {
  requireValue(typeof value === 'string' &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value) &&
    value !== '00000000-0000-0000-0000-000000000000', 'VIVA_INVALID_ID');
  return value.toLowerCase();
}

function checkOrderCode(code) {
  requireValue(typeof code === 'string' && /^\d{16}$/.test(code) && code !== '0000000000000000',
    'VIVA_INVALID_ORDER');
  return code;
}

// Viva may send 16-digit order IDs as bare JSON integers above MAX_SAFE_INTEGER.
// Validate first, then quote long integer tokens outside strings, including in
// webhook EventData. Internally retain decimal tokens for exact cents validation.
function parseObject(raw, retainDecimals) {
  requireValue(typeof raw === 'string' && raw.length <= 131072);
  try {
    JSON.parse(raw);
    const safe = raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
      if (token.startsWith('"')) return token;
      return /^-?\d{16,}$/.test(token) || (retainDecimals && /[.eE]/.test(token))
        ? JSON.stringify(token) : token;
    });
    const data = JSON.parse(safe);
    requireValue(data && typeof data === 'object' && !Array.isArray(data));
    return data;
  } catch {
    // SyntaxError messages can contain fragments of credentials and card data.
    throw new Error('VIVA_INVALID_RESPONSE');
  }
}

export function parseVivaJson(raw) {
  return parseObject(raw, false);
}

// Create-order and recurring POST requests use cents. Retrieve and recurring
// responses express money in major units. Reject sub-cent values, never round.
function toCents(amount) {
  requireValue(typeof amount === 'string' || typeof amount === 'number');
  const match = /^(-?(?:0|[1-9]\d*))(?:\.(\d{1,2})0*)?$/.exec(String(amount));
  requireValue(match);
  const cents = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  requireValue(Number.isSafeInteger(cents));
  return cents;
}

function paymentFields(amountCents, reference, description, sourceCode) {
  requireValue(Number.isSafeInteger(amountCents) && amountCents >= 30 &&
    [reference, description].every(s => typeof s === 'string' &&
      s.trim().length > 0 && s.length <= 2048 && !/[\u0000-\u001f]/.test(s)), 'VIVA_INVALID_PAYMENT');
  return { amount: amountCents, merchantTrns: reference, customerTrns: description, sourceCode };
}

function basic(id, secret) {
  return 'Basic ' + Buffer.from(id + ':' + secret, 'utf8').toString('base64');
}

function createClient({ environment, clientId, clientSecret, fetchImpl = fetch }) {
  requireValue((environment === 'live' || environment === 'demo') &&
    [clientId, clientSecret].every(s => typeof s === 'string' && /^\S+$/.test(s)) &&
    !clientId.includes(':') && typeof fetchImpl === 'function', 'VIVA_INVALID_CONFIG');
  const host = hosts[environment];
  let token;
  let expiresAt = 0;

  async function request(url, authorization, body, type = 'application/json') {
    // In particular, a timed-out charge might have succeeded. Never retry a POST.
    let response, raw;
    try {
      response = await fetchImpl(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: authorization, Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': type }),
        },
        body, redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      if (response.ok) raw = await response.text();
    } catch {
      throw new Error('VIVA_NETWORK_ERROR');
    }
    requireValue(response.ok, 'VIVA_HTTP_ERROR');
    return parseObject(raw, true);
  }

  async function bearer() {
    if (Date.now() >= expiresAt) {
      const result = await request(host.auth + '/connect/token', basic(clientId, clientSecret),
        'grant_type=client_credentials', 'application/x-www-form-urlencoded');
      requireValue(typeof result.access_token === 'string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(result.access_token) &&
        result.token_type === 'Bearer' && Number.isSafeInteger(result.expires_in) && result.expires_in > 0,
        'VIVA_TOKEN_ERROR');
      token = 'Bearer ' + result.access_token;
      expiresAt = Date.now() + (Math.min(result.expires_in, 3600) - 60) * 1000;
    }
    return token;
  }

  // URL registration only. The public challenge never authenticates event POSTs.
  // The current merchant endpoint uses Smart Checkout OAuth rather than the
  // deprecated /api/messages/config/token endpoint.
  async function retrieveWebhookKey() {
    const authorization = await bearer();
    const result = await request(host.api + '/acquiring/v1/webhooks/token', authorization);
    const key = result.key;
    requireValue(typeof key === 'string' && /^[A-Za-z0-9+/_-]{20,254}={0,2}$/.test(key) &&
      key !== clientSecret && key !== clientId && 'Bearer ' + key !== authorization,
      'VIVA_INVALID_WEBHOOK_KEY');
    return key;
  }

  return { host, request, bearer, retrieveWebhookKey };
}

export async function retrieveWebhookKey(config) {
  return createClient(config).retrieveWebhookKey();
}

export function createViva(config) {
  const { sourceCode, merchantId, apiKey } = config;
  requireValue(typeof sourceCode === 'string' && /^\d{4}$/.test(sourceCode) &&
    typeof apiKey === 'string' && /^\S+$/.test(apiKey), 'VIVA_INVALID_CONFIG');
  uuid(merchantId);
  const { host, request, bearer, retrieveWebhookKey } = createClient(config);

  function checkoutUrl(orderCode) {
    return host.checkout + '/web/checkout?ref=' + checkOrderCode(orderCode);
  }

  // The caller must record explicit recurring consent before creating an order.
  async function createOrder({ amountCents, reference, description }) {
    const body = {
      ...paymentFields(amountCents, reference, description, sourceCode),
      currencyCode: 978, customer: { requestLang: 'el-GR' }, paymentTimeout: 1800,
      allowRecurring: true, preauth: false, disableExactAmount: false,
    };
    const { orderCode } = await request(host.api + '/checkout/v2/orders', await bearer(), JSON.stringify(body));
    return { orderCode, checkoutUrl: checkoutUrl(orderCode) };
  }

  async function retrieveTransaction(id) {
    const transactionId = uuid(id);
    const tx = await request(host.api + '/checkout/v2/transactions/' + transactionId, await bearer());
    const { statusId, transactionTypeId, merchantTrns: reference, insDate } = tx;
    const orderCode = checkOrderCode(tx.orderCode);
    const amountCents = toCents(tx.amount);
    const parentId = tx.parentId == null ? null : uuid(tx.parentId);
    // Retrieve may omit sourceCode and transactionId. The backend still checks
    // the local order, reference, amount and owner before granting access.
    requireValue(tx.transactionId == null || uuid(tx.transactionId) === transactionId);
    requireValue(tx.sourceCode == null || tx.sourceCode === sourceCode);
    requireValue(typeof statusId === 'string' && /^[A-Z]{1,2}$/.test(statusId) &&
      Number.isSafeInteger(transactionTypeId) &&
      typeof reference === 'string' && reference.trim().length > 0 && reference.length <= 2048 &&
      typeof insDate === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(insDate) &&
      Number.isFinite(Date.parse(insDate)) &&
      (typeof tx.currencyCode === 'string' || typeof tx.currencyCode === 'number') &&
      /^\d{3}$/.test(String(tx.currencyCode)));
    const currencyCode = String(tx.currencyCode);
    // Only direct card charges qualify. A refund or preauthorization can also
    // return F. Renewal eligibility is established by the initial charge alone.
    const paid = statusId === 'F' && transactionTypeId === 5 && currencyCode === '978' && amountCents > 0;
    return {
      transactionId, orderCode, amountCents, currencyCode, reference, statusId, transactionTypeId,
      sourceCode: tx.sourceCode ?? null, insDate, parentId, paid, recurring: paid && tx.recurringSupport === true,
    };
  }

  // https://developer.viva.com/tutorials/payments/create-a-recurring-payment/
  // Called only for a reserved renewal, using the original approved transaction.
  async function chargeRecurring({ initialTransactionId, amountCents, reference, description }) {
    const initialId = uuid(initialTransactionId);
    const body = { ...paymentFields(amountCents, reference, description, sourceCode), currencyCode: '978' };
    const result = await request(host.checkout + '/api/transactions/' + initialId,
      basic(merchantId, apiKey), JSON.stringify(body));
    requireValue(result.Success === true && result.ErrorCode === 0 && result.StatusId === 'F' &&
      (result.CurrencyCode === '978' || result.CurrencyCode === 978) && toCents(result.Amount) === amountCents,
      'VIVA_UNCONFIRMED_CHARGE');
    const transactionId = uuid(result.TransactionId);
    requireValue(transactionId !== initialId, 'VIVA_UNCONFIRMED_CHARGE');
    return { transactionId };
  }

  return { checkoutUrl, createOrder, retrieveTransaction, chargeRecurring, retrieveWebhookKey };
}
