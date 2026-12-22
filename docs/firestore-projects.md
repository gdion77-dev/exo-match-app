# Project creation and Firestore rules

Both web clients require the root Netlify functions on the same origin. The
`projects` handler checks production deploy metadata, canonical origin and
Firebase credentials. It verifies the Firebase ID token with revocation checking,
then checks that the current account is enabled and its verified email matches.
An unavailable backend cannot create a case. Client-side creation and counter
writes have no fallback.

## Access and monthly usage

- A read-only POST with `{"action":"access"}` checks earlier access grants.
  The two existing verified operator addresses and active Admin/{uid} grants
  qualify for Pro. A grant is distinct from a Firestore administrator role.
  Legacy tracking, active and trialing records keep their prior eligibility
  when dates are absent. When dates exist the server checks the term.
  Among eligible legacy records Pro takes precedence. An active status with
  contradictory dates requires review before any new checkout. Payment and
  scheduled renewal code remains unchanged.
- For creation, the server rechecks these records and, when live billing is
  enabled, reads the owner's live paid term. A paid term survives cancellation
  until expiry. A demo, a pending order or a redirect cannot grant access.
  Project creation and legacy access checks never contact a payment provider.
- The creation POST accepts only requestId (UUID v4), fullName, afm and
  ocwNumber. The server supplies the ID, owner, timestamps, defaults and plan.
  One Firestore transaction reads the entitlement and count, creates a case
  and records the count and request receipt. A retry in the same form uses the
  same key. Reusing the key with other data or after deletion returns a conflict.
  A page reload discards the in-memory key. Check existing cases before
  resubmitting after a reload and an uncertain response.
- Basic permits five creations per UTC calendar month, retaining the previous
  calendar convention. Pro has no monthly cap. The private document
  projectCreateRequests/{uid} is authoritative after cutover. Its requests
  subcollection holds a digest and project ID per request. user_usage/{uid}
  is a read-only display mirror for the client. A deletion never credits a slot.
- On the first eligible creation attempt the function reads the previous count
  and projects belonging to that UID using a metadata-only projection.
  It takes the higher of the valid current count and surviving cases by server
  creation time. If already at the Basic limit, it saves that baseline without
  creating a case. A malformed or future counter requires manual review.
  Cases deleted before the first check cannot be reconstructed if the old
  counter is also missing or inaccurate. Check latency and read volume for
  large legacy accounts before release.
- The policy keeps verified owner read, update and delete access to existing
  cases and verified administrator access. The subscription limit applies to
  new cases. Only authorized server code can create cases, issue grants,
  change usage, write billing records or assign roles. Server IAM remains a
  separate trust boundary and must be reviewed independently of client rules.

## Local verification

Run `node --test tests/*.test.mjs` with Node 24. Build each client using its
own lockfile and `npm run build`. The two emulator tests use a separate
disposable directory and synthetic data. They require a clean local Firebase
CLI environment with no account credentials. The rule tests clear the emulated
database. Never reuse an emulator containing other work.

For a reproducible isolated run, copy firebase.emulator.json, both rule files
at their existing paths, netlify/ and tests/ into an empty test directory.
Use Node 24, a local JDK and the following commands there. No application
secrets, live projects or payment accounts are needed.

```sh
npm install --no-save --ignore-scripts firebase@13.5.1 @firebase/rules-unit-testing@6.0.0 firebase-admin@13.7.0 @google-cloud/firestore@7.11.6 firebase-tools@14.27.0
unset GOOGLE_APPLICATION_CREDENTIALS FIREBASE_TOKEN
export GCLOUD_PROJECT=demo-exomatch-local GOOGLE_CLOUD_PROJECT=demo-exomatch-local
./node_modules/.bin/firebase emulators:exec --config firebase.emulator.json --project demo-exomatch-local --only auth,firestore "node tests/firestore-rules.emulator.mjs && node tests/project-create.emulator.mjs"
```

## Coordinated release, subject to owner approval

1. Confirm the production Firebase settings from the checkout runbook, including
   the dedicated service account and default database. Confirm database get
   and entity get/list/create/update permissions, Auth lookup and token
   revocation checks. The Admin SDK operates outside client security rules.
   Do not expose production credentials to previews or client bundles.
2. Keep payment switches disabled. Verify the currently active rules, preserve
   a rollback copy, review old grants and usage anomalies, and plan for a
   maintenance window. This change contains no bulk migration.
3. Coordinate deployment of the function, clients and matching Firestore rules.
   Old clients become unable to create cases under the new rules. Old rules
   still allow direct creation even after the function becomes available.
   Avoid concurrent use of the two write paths during cutover. Require a
   refresh of old tabs. Check sign-in, registration, recovery, editing and both
   creation entry points with authorized test accounts before reopening.
4. If a rollback is needed, suspend creation until the clients, server and rules
   agree. Preserve the private counts and receipts. Reconcile any intervening
   writes before resuming creation. Never unpause billing to test a release.
