# ExoMatch Viva webhook checks

This code does not register webhooks or enable payments. Use the existing
[checkout release procedure](viva-checkout.md) only after separate approval.

- The production function requires the published canonical deployment, the
  ExoMatch Firebase project, its default database and dedicated service identity,
  and source 3123. During setup, the verification GET is restricted to the
  configured Viva addresses. Checkout and scheduled renewal remain blocked
  until setup is explicitly false and renewals are explicitly true.
- Transaction Payment Created (1796) goes through the existing authenticated
  transaction lookup and local payment matching. A callback or browser
  redirect cannot grant a paid term on its own.
- Transaction Reversal Created (1797) has a distinct transaction ID and
  parent ID. For source Default, require a known parent payment and matching
  order. The original sale must independently show reversal or dispute status
  before pausing automatic renewal for review. A duplicate preserves the
  initial review time. No refund request or automatic credit is issued.
- A known unsettled order or known renewal transaction returns HTTP 409
  to request redelivery. A Default event without either local identifier
  may belong to another application. It is acknowledged without changing
  any subscription. Reconcile unresolved attempts manually if an event
  arrived before either identifier was recorded. Do not retry a charge.
- Other numbered sources, including Booking, are acknowledged without a
  billing lookup. No changes to their webhooks or credentials are required.

## Local verification

Run `node --test tests/*.test.mjs` on Node 24. For the integration test use
a fresh local directory with netlify/, tests/emulator/, firestore.rules and firebase.viva-emulator.json from this revision,
Node 24, a JDK, and no credentials. All provider requests are simulated.

```sh
npm install --no-save --ignore-scripts firebase-admin@13.7.0 @google-cloud/firestore@7.11.6 firebase-tools@14.27.0
unset GOOGLE_APPLICATION_CREDENTIALS FIREBASE_TOKEN
export GCLOUD_PROJECT=demo-exomatch-local GOOGLE_CLOUD_PROJECT=demo-exomatch-local
./node_modules/.bin/firebase emulators:exec --config firebase.viva-emulator.json --project demo-exomatch-local --only auth,firestore "node tests/emulator/viva-webhook.mjs"
```

This tests the handlers and persistence under synthetic events. Actual
registration, delivery from Viva, live merchant authentication and card
eligibility must be checked separately. Do not log event bodies or keys.

[Payment events](https://developer.viva.com/webhooks-for-payments/) ·
[Reversal format](https://developer.viva.com/webhooks-for-payments/transaction-reversal-created/)
