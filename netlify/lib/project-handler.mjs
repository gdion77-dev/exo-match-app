import { checkedIdentity, createProject, previousAccess, ProjectError } from './projects.mjs';

const origin = 'https://match.exosuite.gr';
const projectId = 'exomatch-pro';

function response(status, data) {
  return Response.json(data, { status, headers: {
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
  } });
}

// Project creation must also work for existing grants while checkout is disabled.
// This function never initializes a payment client or makes a provider request.
async function openFirebase(env, context) {
  if (context?.deploy?.context !== 'production' || context.deploy.published !== true ||
      env.BILLING_ORIGIN !== origin || env.BILLING_FIREBASE_PROJECT_ID !== projectId ||
      env.BILLING_DATABASE_ID !== '(default)' || env.FIRESTORE_EMULATOR_HOST ||
      env.FIREBASE_AUTH_EMULATOR_HOST) throw new ProjectError('unavailable', 503);
  const credentials = JSON.parse(env.BILLING_FIREBASE_CREDENTIALS);
  if (credentials.type !== 'service_account' || credentials.project_id !== projectId ||
      credentials.client_email !== 'exomatch-billing@exomatch-pro.iam.gserviceaccount.com' ||
      !credentials.private_key) throw new ProjectError('unavailable', 503);
  const [admin, { getAuth }, { getFirestore }] = await Promise.all([
    import('firebase-admin/app'), import('firebase-admin/auth'), import('firebase-admin/firestore'),
  ]);
  const app = admin.getApps().find(item => item.name === 'projects') ??
    admin.initializeApp({ projectId, credential: admin.cert(credentials) }, 'projects');
  return { auth: getAuth(app), db: getFirestore(app) };
}

async function parseBody(req) {
  const max = 4096;
  if (!/^application\/json(?:;|$)/i.test(req.headers.get('content-type') ?? '') ||
      Number(req.headers.get('content-length')) > max || !req.body) throw new ProjectError('invalid');
  const reader = req.body.getReader();
  const data = new Uint8Array(max);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > max) {
        await reader.cancel();
        throw new ProjectError('invalid');
      }
      data.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length)));
  } catch {
    throw new ProjectError('invalid');
  } finally {
    reader.releaseLock();
  }
}

export async function projectsHandler(req, context, env = process.env, open = openFirebase) {
  try {
    if (req.method !== 'POST') return response(405, { error: 'invalid' });
    if (new URL(req.url).origin !== origin || req.headers.get('origin') !== origin) {
      return response(403, { error: 'unauthorized' });
    }
    const token = /^Bearer ([^\s]+)$/.exec(req.headers.get('authorization') ?? '')?.[1];
    if (!token) return response(401, { error: 'unauthorized' });
    const body = await parseBody(req);
    const { auth, db } = await open(env, context);
    let user;
    try {
      user = await auth.verifyIdToken(token, true);
    } catch {
      return response(401, { error: 'unauthorized' });
    }
    const { uid, email } = checkedIdentity(user);
    const account = await auth.getUser(uid);
    if (account.disabled || !account.emailVerified || account.email !== email) {
      return response(403, { error: 'unauthorized' });
    }
    if (body?.action === 'access' && Object.keys(body).length === 1) {
      return response(200, await previousAccess(db, { uid, email }));
    }
    const allowLive = env.VIVA_ENV === 'live' && env.VIVA_LIVE_ENABLED === 'true';
    return response(200, await createProject({ db, user, body, allowLive }));
  } catch (error) {
    if (error instanceof ProjectError) return response(error.status, { error: error.message });
    // Never echo Firebase diagnostics, ID tokens, input, or credential parsing errors.
    return response(503, { error: 'unavailable' });
  }
}
