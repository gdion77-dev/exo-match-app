// Shared policy for the two ExoMatch entry points. Firebase remains the mail provider.
export const RESEND_DELAY_MS = 60_000;

export function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  return typeof code === 'string' && /^[a-z0-9/-]{1,80}$/i.test(code) ? code : 'unknown';
}

export function verificationError(error: unknown): string {
  const code = errorCode(error);
  const messages: Record<string, string> = {
    'auth/too-many-requests': 'Υπερβολικά πολλές προσπάθειες. Περιμένετε και δοκιμάστε ξανά αργότερα.',
    'auth/network-request-failed': 'Δεν ήταν δυνατή η επικοινωνία με το Firebase. Ελέγξτε τη σύνδεσή σας.',
    'auth/user-token-expired': 'Η συνεδρία έχει λήξει. Αποσυνδεθείτε και συνδεθείτε ξανά.',
    'auth/invalid-user-token': 'Η συνεδρία δεν είναι έγκυρη. Συνδεθείτε ξανά.',
    'auth/user-disabled': 'Ο λογαριασμός έχει απενεργοποιηθεί. Επικοινωνήστε με την υποστήριξη.',
    'auth/unauthorized-domain': 'Η διεύθυνση της εφαρμογής δεν έχει εξουσιοδοτηθεί στο Firebase.',
    'auth/quota-exceeded': 'Έχει εξαντληθεί το όριο αποστολών. Δοκιμάστε αργότερα.',
  };
  return (messages[code] || 'Δεν ολοκληρώθηκε το αίτημα επιβεβαίωσης email. Δοκιμάστε ξανά ή επικοινωνήστε με την υποστήριξη.') + ' (' + code + ')';
}

export function remainingSeconds(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

// Only the authenticated user's address is used; caller must never overwrite an existing profile.
export function newProfile(email: string, createdAt: string, fields: Record<string, unknown> = {}) {
  return { ...fields, email, createdAt, role: 'user' as const };
}
