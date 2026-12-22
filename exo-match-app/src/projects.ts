type ProjectFields = { fullName: string; afm: string; ocwNumber: string };
export type ProjectRequest = ProjectFields & { uid: string; requestId: string };
type Session = { uid: string; emailVerified: boolean; getIdToken(): Promise<string> };
type CreatedProject = { projectId: string; count: number; month: string; plan: 'BASIC' | 'PRO' };

const messages = new Map([
  ['invalid', 'Ελέγξτε το ονοματεπώνυμο, το ΑΦΜ και τον αριθμό αίτησης.'],
  ['unauthorized', 'Συνδεθείτε ξανά με επιβεβαιωμένο email.'],
  ['subscription', 'Για νέο φάκελο χρειάζεται ενεργή συνδρομή. Ελέγξτε τη συνδρομή σας.'],
  ['limit', 'Έχετε φτάσει το μηνιαίο όριο των 5 φακέλων του Basic.'],
  ['usage', 'Δεν ήταν δυνατή η επιβεβαίωση του μηνιαίου μετρητή. Επικοινωνήστε με την υποστήριξη.'],
  ['conflict', 'Το αίτημα έχει ήδη χρησιμοποιηθεί. Ελέγξτε τους φακέλους σας πριν συνεχίσετε.'],
]);
const unavailable = 'Δεν επιβεβαιώθηκε η δημιουργία. Δοκιμάστε ξανά με τα ίδια στοιχεία για να αποφύγετε διπλή καταχώριση.';

export function projectError(error: unknown) {
  return error instanceof Error ? messages.get(error.message) ?? unavailable : unavailable;
}

// Retain the same id only in memory while retrying the same account and form.
export function projectRequest(uid: string, fields: ProjectFields, previous: ProjectRequest | null = null): ProjectRequest {
  const fullName = fields.fullName.trim();
  const afm = fields.afm.trim();
  const ocwNumber = fields.ocwNumber.trim();
  if (!fullName || fullName.length > 199 || ocwNumber.length > 49 ||
      (afm && !/^\d{9}$/.test(afm)) || /[\u0000-\u001f\u007f]/.test(fullName + ocwNumber)) {
    throw new Error('invalid');
  }
  if (previous?.uid === uid && previous.fullName === fullName &&
      previous.afm === afm && previous.ocwNumber === ocwNumber) return previous;
  return { uid, requestId: crypto.randomUUID(), fullName, afm, ocwNumber };
}

async function callProjects(user: Session, body: Record<string, string>, isCurrent: () => boolean) {
  const checkSession = () => {
    if (!isCurrent() || !user.emailVerified) throw new Error('unauthorized');
  };
  checkSession();
  const token = await user.getIdToken();
  checkSession();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 28000);
  try {
    const response = await fetch('/.netlify/functions/projects', {
      method: 'POST', mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      referrerPolicy: 'strict-origin', body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw new Error('unavailable');
    const data = await response.json();
    checkSession();
    if (response.status !== 200 || !data || typeof data !== 'object' || Array.isArray(data) || 'error' in data) {
      throw new Error(messages.has(data?.error) ? data.error : 'unavailable');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

type PriorAccess = { plan: 'BASIC' | 'PRO' | null; review: boolean };

export async function previousAccess(user: Session, isCurrent: () => boolean): Promise<PriorAccess> {
  const { plan, review } = await callProjects(user, { action: 'access' }, isCurrent);
  if ((plan !== null && plan !== 'BASIC' && plan !== 'PRO') || typeof review !== 'boolean' || (plan && review)) {
    throw new Error('unavailable');
  }
  return { plan, review };
}

export async function createProject(user: Session, request: ProjectRequest, isCurrent: () => boolean): Promise<CreatedProject> {
  if (request.uid !== user.uid) throw new Error('unauthorized');
  const { requestId, fullName, afm, ocwNumber } = request;
  const data = await callProjects(user, { requestId, fullName, afm, ocwNumber }, isCurrent);
  const { projectId, count, month, plan } = data;
  if (typeof projectId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(projectId) ||
      !Number.isSafeInteger(count) || count < 0 || typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
      (plan !== 'BASIC' && plan !== 'PRO')) throw new Error('unavailable');
  return { projectId, count, month, plan };
}
