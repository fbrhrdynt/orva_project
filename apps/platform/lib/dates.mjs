// Business dates. "Today" is the calendar date in the organization's business
// time zone (ORVA_TIMEZONE, default Asia/Jakarta: the same zone as the database
// session), never the UTC date: between 00:00 and 07:00 WIB those differ by a day.
export const BUSINESS_TZ = process.env.ORVA_TIMEZONE || 'Asia/Jakarta';
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** YYYY-MM-DD of `d` (default now) in the business time zone. */
export const todayIso = (d = new Date()) => fmt.format(d);
