import { createBilling } from './billing.mjs';
import { createViva } from './viva.mjs';

function validProductionIdentity(raw) {
  try {
    const key = JSON.parse(raw);
    return key.type === 'service_account' && key.project_id === 'exomatch-pro' &&
      key.client_email === 'exomatch-billing@exomatch-pro.iam.gserviceaccount.com' &&
      typeof key.private_key === 'string' && key.private_key.length > 0;
  } catch {
    // JSON parser diagnostics can include private material.
    return false;
  }
}

// Deployment metadata comes from Netlify, never the incoming JSON or a query.
export function settings(env, context) {
  const environment = env.VIVA_ENV;
  if (!environment || environment === 'off') return null;
  const live = environment === 'live';
  const origin = env.BILLING_ORIGIN;
  const projectId = env.BILLING_FIREBASE_PROJECT_ID;
  if ((!live && environment !== 'demo') ||
    !projectId || !env.BILLING_DATABASE_ID || !env.BILLING_FIREBASE_CREDENTIALS ||
    !origin || new URL(origin).origin !== origin || !origin.startsWith('https://') ||
    !env.VIVA_MERCHANT_ID || !env.VIVA_API_KEY || !env.VIVA_CLIENT_ID || !env.VIVA_CLIENT_SECRET ||
    !/^\d{4}$/.test(env.VIVA_SOURCE_CODE ?? '') ||
    (live && (env.VIVA_LIVE_ENABLED !== 'true' || context?.deploy?.context !== 'production' ||
      context.deploy.published !== true || origin !== 'https://match.exosuite.gr' ||
      projectId !== 'exomatch-pro' || env.BILLING_DATABASE_ID !== '(default)' ||
      env.VIVA_SOURCE_CODE !== '3123' || !validProductionIdentity(env.BILLING_FIREBASE_CREDENTIALS))) ||
    (!live && (projectId === 'exomatch-pro' || origin === 'https://match.exosuite.gr'))) {
    throw new Error('BILLING_CONFIG');
  }
  return {
    environment, origin, projectId, databaseId: env.BILLING_DATABASE_ID,
    credentials: env.BILLING_FIREBASE_CREDENTIALS,
    // In production checkout and the scheduler stay disabled until setup is explicitly closed.
    renewals: env.VIVA_RENEWALS_ENABLED === 'true' &&
      (live ? env.VIVA_WEBHOOK_SETUP === 'false' : env.VIVA_WEBHOOK_SETUP !== 'true'),
    setup: env.VIVA_WEBHOOK_SETUP === 'true',
    provider: {
      environment, merchantId: env.VIVA_MERCHANT_ID, apiKey: env.VIVA_API_KEY,
      sourceCode: env.VIVA_SOURCE_CODE, clientId: env.VIVA_CLIENT_ID, clientSecret: env.VIVA_CLIENT_SECRET,
    },
  };
}

let cached;
export async function connect(config) {
  if (cached) return cached;
  const [admin, { getAuth }, { getFirestore }] = await Promise.all([
    import('firebase-admin/app'), import('firebase-admin/auth'), import('firebase-admin/firestore'),
  ]);
  const credentials = JSON.parse(config.credentials);
  if (credentials.project_id !== config.projectId) throw new Error('BILLING_CONFIG');
  const app = admin.getApps().find(item => item.name === 'billing') ??
    admin.initializeApp({ projectId: config.projectId, credential: admin.cert(credentials) }, 'billing');
  const db = config.databaseId === '(default)' ? getFirestore(app) : getFirestore(app, config.databaseId);
  const scope = db.doc('vivaBilling/' + config.environment);
  const viva = createViva(config.provider);
  async function hasLegacy(uid) {
    const [adminDoc, subscriptions] = await Promise.all([
      db.collection('Admin').doc(uid).get(),
      db.collection('customers').doc(uid).collection('subscriptions')
        .where('status','in',['tracking','active','trialing']).limit(1).get(),
    ]);
    return adminDoc.data()?.status === 'active' || !subscriptions.empty;
  }
  const billing = createBilling({ scope, viva, environment: config.environment, hasLegacy });
  const auth = getAuth(app);
  async function canRenew(uid) {
    try {
      const account = await auth.getUser(uid);
      return account.emailVerified === true && !account.disabled && !(await hasLegacy(uid));
    } catch (error) {
      if (error?.code === 'auth/user-not-found') return false;
      throw error; // No charge if the account check is unavailable.
    }
  }
  cached = { scope, viva, billing, canRenew, verify: token => auth.verifyIdToken(token, true) };
  return cached;
}
