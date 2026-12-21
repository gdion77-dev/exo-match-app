import { settings, connect } from '../lib/runtime.mjs';
import { runRenewals } from '../lib/renewals.mjs';

export const config = { schedule: '*/5 * * * *' };

export default async function scheduled(_req, context) {
  try {
    const options = settings(process.env, context);
    if (!options?.renewals) return;
    const { scope, viva, billing, canRenew } = await connect(options);
    const counts = await runRenewals({ scope, viva, canRenew, settle: billing.settle });
    if (counts.processed) console.info('Renewal counts', counts);
  } catch {
    // Surface the failed execution without personal data, tokens, or provider responses.
    throw new Error('RENEWAL_JOB_FAILED');
  }
}
