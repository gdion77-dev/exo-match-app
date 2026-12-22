import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CreditCard, Loader2, Lock } from 'lucide-react';
import type { User } from 'firebase/auth';
import { auth } from './firebase';

const plans = {
  BASIC: { title: 'Basic', price: '19,90 €', detail: 'Έως 5 υποθέσεις τον μήνα' },
  PRO: { title: 'Pro', price: '39,90 €', detail: 'Απεριόριστες υποθέσεις' },
} as const;

type Plan = keyof typeof plans;
export type BillingStatus = {
  environment: 'demo' | 'live' | 'off';
  plan: Plan | null;
  active: boolean;
  until: number | null;
  autoRenew: boolean;
  review: boolean;
  pending: boolean;
  canCheckout: boolean;
};

function isStatus(value: Record<string, unknown>): value is BillingStatus {
  const { environment, plan, until, active, autoRenew, review, pending, canCheckout } = value;
  return (environment === 'off' || environment === 'demo' || environment === 'live')
    && (plan === null || plan === 'BASIC' || plan === 'PRO')
    && (until === null || (typeof until === 'number' && Number.isSafeInteger(until) && until > 0 && until <= 8.64e15))
    && [active, autoRenew, review, pending, canCheckout].every(v => typeof v === 'boolean')
    && (!active || (environment !== 'off' && plan !== null && until !== null))
    && (!canCheckout || (environment !== 'off' && !active && !pending && !review && !autoRenew));
}

function checkSession(user: User) {
  if (auth.currentUser?.uid !== user.uid || !auth.currentUser.emailVerified) throw new Error('unauthorized');
}

async function post(user: User, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  checkSession(user);
  const token = await user.getIdToken();
  checkSession(user);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 28000);
  try {
    const response = await fetch('/.netlify/functions/billing', {
      method: 'POST', mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      // Preserve Origin for the server check and omit the Viva return path and query.
      referrerPolicy: 'strict-origin', body: JSON.stringify(body), signal: controller.signal,
    });
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('unavailable');
    const data = await response.json();
    checkSession(user);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('unavailable');
    if (!response.ok) {
      const known = ['busy', 'active', 'unauthorized', 'invalid', 'pending', 'legacy'];
      throw new Error(known.includes(data.error) ? data.error : 'unavailable');
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

export async function billingRequest(user: User, body: Record<string, unknown>): Promise<BillingStatus> {
  const data = await post(user, body);
  if (!isStatus(data)) throw new Error('unavailable');
  return data;
}

// Only the exact hosted checkout URL for the environment displayed to this user is valid.
function checkoutTarget(data: Record<string, unknown>, environment: BillingStatus['environment']) {
  const { checkoutUrl } = data;
  const host = environment === 'live' ? 'www' : 'demo';
  const prefix = 'https://' + host + '.vivapayments.com/web/checkout?ref=';
  if (environment === 'off' || environment !== data.environment || typeof checkoutUrl !== 'string'
      || !checkoutUrl.startsWith(prefix) || !/^(?!0{16}$)\d{16}$/.test(checkoutUrl.slice(prefix.length))) {
    throw new Error('unavailable');
  }
  return checkoutUrl;
}

type PanelProps = {
  user: User;
  status: BillingStatus | null;
  onChange: (status: BillingStatus) => void;
  legacy: boolean;
  returnMessage: string;
  retry: () => void;
  openPolicy: (policy: 'TOS' | 'PRIVACY') => void;
};

export function BillingPanel(props: PanelProps) {
  // A change of user or environment invalidates a prior selection and consent.
  return <Subscription key={props.user.uid + ':' + props.status?.environment} {...props} />;
}

function Subscription({ user, status, onChange, legacy, returnMessage, retry, openPolicy }: PanelProps) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [consent, setConsent] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const demo = status?.environment === 'demo';
  const framed = window.self !== window.top;
  const hold = status?.review || status?.pending;
  const canCheckout = !!status?.canCheckout && !legacy && !hold && !framed && !busy && !error;
  const selected = plan && plans[plan];
  const until = status?.until && new Date(status.until).toLocaleString('el-GR', {
    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }) + ' UTC';

  async function submit(action: 'checkout' | 'cancel') {
    if (!status || locked.current) return;
    if (action === 'checkout' && (!canCheckout || !plan || !consent)) return;
    if (action === 'cancel' && (!status.autoRenew || !confirmCancel)) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    let redirecting = false;
    try {
      if (action === 'checkout') {
        const result = await post(user, { action, plan, consent: true, consentVersion: 'monthly-v1' });
        if (!mounted.current) return;
        checkSession(user);
        window.location.assign(checkoutTarget(result, status.environment));
        redirecting = true;
      } else {
        const next = await billingRequest(user, { action });
        if (!mounted.current) return;
        checkSession(user);
        if (next.environment !== status.environment || next.autoRenew) throw new Error('unavailable');
        setConfirmCancel(false);
        setMessage('Η αυτόματη ανανέωση απενεργοποιήθηκε.');
        onChange(next);
      }
    } catch (reason) {
      if (!mounted.current) return;
      const code = reason instanceof Error ? reason.message : '';
      setConsent(false);
      if (code === 'unauthorized') setError('Η συνεδρία σας έληξε. Συνδεθείτε ξανά.');
      else if (action === 'cancel') setError('Δεν επιβεβαιώθηκε η διακοπή της ανανέωσης. Ελέγξτε ξανά την κατάσταση της συνδρομής.');
      else if (code === 'active' || code === 'legacy') setError('Υπάρχει ήδη ενεργή πρόσβαση. Ελέγξτε την κατάσταση της συνδρομής.');
      else if (code === 'pending' || code === 'busy') setError('Υπάρχει πληρωμή σε εξέλιξη. Ελέγξτε ξανά την κατάσταση σε λίγο.');
      else setError('Δεν ήταν δυνατή η μετάβαση στη Viva. Ελέγξτε την κατάσταση της συνδρομής πριν δοκιμάσετε ξανά.');
    } finally {
      if (mounted.current && !redirecting) {
        locked.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <section aria-label="Συνδρομή ExoMatch" aria-busy={busy} className="mx-auto max-w-2xl space-y-5 text-left text-sm leading-relaxed text-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <img src="https://www.vivapayments.com/Content/img/logo_wallet-dark.svg"
          alt="Viva.com" referrerPolicy="no-referrer" width="121" height="21"
          className="box-content rounded-lg bg-white px-3 py-2 text-slate-900" />
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs font-semibold text-cyan-200">
          <button type="button" className="underline underline-offset-4" onClick={() => openPolicy('TOS')}>Όροι, ακύρωση και επιστροφές</button>
          <button type="button" className="underline underline-offset-4" onClick={() => openPolicy('PRIVACY')}>Πολιτική απορρήτου</button>
        </div>
      </div>
      {demo && <p className="rounded-2xl border border-amber-300/40 bg-amber-300/10 p-4 text-amber-100">
        <strong>Viva Demo</strong> · Χρησιμοποιήστε μόνο δοκιμαστική κάρτα. Δεν γίνεται πραγματική χρέωση ούτε ενεργοποίηση συνδρομής στην κανονική εφαρμογή.
      </p>}
      <div role="status" className="space-y-2 empty:hidden">
        {returnMessage && <p>{returnMessage}</p>}
        {message && <p className="text-emerald-300">{message}</p>}
        {!status && <p>Δεν ήταν δυνατός ο έλεγχος της συνδρομής. Δοκιμάστε ξανά σε λίγο.</p>}
        {status?.environment === 'off' && <p>Οι πληρωμές μέσω Viva δεν έχουν ενεργοποιηθεί ακόμη. Δεν μπορεί να γίνει χρέωση.</p>}
        {hold && <p className="rounded-2xl bg-amber-300/10 p-4 text-amber-100">
          {status?.review ? 'Η συναλλαγή χρειάζεται έλεγχο από την υποστήριξη.' : 'Αναμένεται επιβεβαίωση της συναλλαγής.'} Μην επαναλάβετε την πληρωμή.
        </p>}
        {legacy && !status?.active && <p>Ο λογαριασμός σας έχει ήδη πρόσβαση. Για αλλαγή πλάνου επικοινωνήστε με την υποστήριξη.</p>}
      </div>

      {status && (status.active || status.autoRenew) && (
        <div className="space-y-3 rounded-3xl border border-white/15 bg-white/5 p-5">
          {status.plan && <h3 className="text-xl font-bold text-white">{plans[status.plan].title} · {plans[status.plan].price} / μήνα με ΦΠΑ</h3>}
          {status.active && <p>Έχετε πρόσβαση έως {until}.</p>}
          {status.autoRenew ? <>
            {!hold && status.active && <p>Η συνδρομή ανανεώνεται αυτόματα κάθε μήνα. Η επόμενη χρέωση έχει προγραμματιστεί για {until}.</p>}
            {confirmCancel ? (
              <div className="space-y-3">
                <p>Να σταματήσουν οι επόμενες αυτόματες ανανεώσεις; Η πρόσβαση διατηρείται για το διάστημα που έχετε ήδη πληρώσει. Η διακοπή δεν ακυρώνει τυχόν χρέωση που έχει ήδη ξεκινήσει.</p>
                <div className="flex flex-wrap gap-3">
                  <button type="button" disabled={busy} onClick={() => submit('cancel')} className="rounded-xl bg-rose-100 px-4 py-3 font-bold text-rose-950 disabled:opacity-60">
                    {busy ? 'Αποθήκευση…' : 'Ναι, διακοπή ανανέωσης'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => setConfirmCancel(false)} className="rounded-xl border border-white/30 px-4 py-3">Διατήρηση ανανέωσης</button>
                </div>
              </div>
            ) : <button type="button" onClick={() => setConfirmCancel(true)} className="py-2 font-semibold text-rose-200 underline underline-offset-4">Διακοπή αυτόματης ανανέωσης</button>}
          </> : <p>Η αυτόματη ανανέωση είναι απενεργοποιημένη.</p>}
        </div>
      )}

      {status && !status.active && !status.autoRenew && !legacy && !hold && <>
        <fieldset disabled={!canCheckout} className="min-w-0">
          <legend className="mb-3 text-center font-medium text-slate-300">Μηνιαία πλάνα με ΦΠΑ</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['BASIC', 'PRO'] as const).map(id => (
              <label key={id} className={canCheckout ? 'cursor-pointer' : ''}>
                <input type="radio" name="monthly-plan" className="peer sr-only" checked={plan === id}
                  onChange={() => { setPlan(id); setConsent(false); }} />
                <span className="block h-full rounded-3xl border border-white/20 bg-white/5 p-5 peer-checked:border-teal peer-checked:bg-teal/20 peer-focus-visible:ring-2 peer-focus-visible:ring-white">
                  <span className="flex items-center justify-between text-xl font-bold text-white">
                    {plans[id].title}
                    {plan === id && <CheckCircle2 className="h-5 w-5 text-emerald-300" aria-hidden="true" />}
                  </span>
                  <span className="my-2 block text-3xl font-extrabold text-white">{plans[id].price}</span>
                  {plans[id].detail}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {framed && <p>Για πληρωμή, ανοίξτε την εφαρμογή σε ξεχωριστή καρτέλα.</p>}
        {status.canCheckout && !framed && <>
          <p>Η πρόσβαση ενεργοποιείται μετά την επιβεβαίωση της πληρωμής. Αν διακόψετε την ανανέωση, διατηρείτε την πρόσβαση ως τη λήξη της πληρωμένης περιόδου. Δεν επιστρέφεται αναλογικά το υπόλοιπο του μήνα, με εξαίρεση εσφαλμένες χρεώσεις και υποχρεωτικές επιστροφές.</p>
          {selected && <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1 h-5 w-5 shrink-0 accent-emerald-500" checked={consent} disabled={!canCheckout} onChange={event => setConsent(event.target.checked)} />
            <span>Συμφωνώ να χρεωθώ <strong>{selected.price} με ΦΠΑ</strong> για το {selected.title} σήμερα και αυτόματα κάθε μήνα την ίδια ημερομηνία (UTC). Αν η ημερομηνία δεν υπάρχει σε κάποιον μήνα, η χρέωση γίνεται την τελευταία ημέρα του. Μπορώ να διακόψω την ανανέωση από τη «Συνδρομή» πριν από την επόμενη χρέωση.</span>
          </label>}
          <button type="button" disabled={!canCheckout || !plan || !consent} onClick={() => submit('checkout')}
            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-4 py-4 font-extrabold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-300">
            {busy ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : <CreditCard className="h-5 w-5" aria-hidden="true" />}
            {busy ? 'Μετάβαση στη Viva…' : !selected ? 'Επιλέξτε πλάνο' : (demo ? 'Δοκιμή Viva Demo · ' : 'Πληρωμή μέσω Viva · ') + selected.price}
          </button>
          <p className="flex items-center justify-center gap-2 text-xs text-slate-300">
            <Lock className="h-4 w-4 shrink-0" aria-hidden="true" /> Τα στοιχεία της κάρτας συμπληρώνονται μόνο στη Viva.
          </p>
        </>}
        {!status.canCheckout && status.environment !== 'off' && <p>Η έναρξη νέας συνδρομής δεν είναι διαθέσιμη αυτή τη στιγμή.</p>}
      </>}

      {error && <p role="alert" className="text-rose-200">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4 text-xs text-slate-300">
        <button type="button" disabled={busy} className="py-2 font-bold text-cyan-200 underline underline-offset-4 disabled:opacity-50"
          onClick={() => { setError(''); setMessage(''); setConsent(false); setConfirmCancel(false); retry(); }}>Έλεγχος συνδρομής</button>
        <span>Υποστήριξη · <a className="underline underline-offset-4" href="mailto:info@bizboost.gr">info@bizboost.gr</a></span>
      </div>
    </section>
  );
}
