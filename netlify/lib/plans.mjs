// Final EUR amounts in cents, including VAT. The browser only selects a plan.
export const PRICE_CENTS = Object.freeze({ BASIC: 1990, PRO: 3990 });
export const CONSENT_VERSION = 'monthly-v1';
export const isId = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const isOrderCode = value => typeof value === 'string' && /^\d{16}$/.test(value);

export function nextMonth(start, anchorDay) {
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 2, 0);
  end.setUTCDate(Math.min(anchorDay, end.getUTCDate()));
  return end.getTime();
}
