// When the AI works through received mail: once a night, at one time for the whole installation.
//
// New mail is listed at once, and the spam check and sorting by the AI wait for this time, so a
// sign-in code is not held back by a slow model and the inbox is sorted in the morning. Jobs are
// queued with next_at set to the coming run (mailAiQueue.js), so mail that arrives while the
// server is down is simply due when it comes back.

import { query } from './db.js';

const SETTING_KEY = 'mail_ai_schedule';
const DEFAULT_TIME = '05:00';
const CONFIG_TTL_MS = 30_000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class MailAiScheduleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MailAiScheduleError';
    this.status = 400;
  }
}

export function isTimeZone(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// Node takes TZ from the environment, a container usually runs in UTC.
const defaultTimeZone = () => (isTimeZone(process.env.TZ) ? process.env.TZ : 'UTC');

let cached = null;
let cachedAt = 0;

export async function getMailAiSchedule() {
  if (cachedAt && Date.now() - cachedAt < CONFIG_TTL_MS) return cached;
  const { rows } = await query('SELECT value FROM system_settings WHERE key = $1', [SETTING_KEY]);
  let stored;
  try { stored = rows[0] ? JSON.parse(rows[0].value) : null; } catch { stored = null; }
  cached = {
    time: TIME_RE.test(stored?.time) ? stored.time : DEFAULT_TIME,
    timeZone: isTimeZone(stored?.timeZone) ? stored.timeZone : defaultTimeZone(),
  };
  cachedAt = Date.now();
  return cached;
}

/** Store a new time and move what is waiting to it. */
export async function saveMailAiSchedule({ time, timeZone } = {}) {
  if (!TIME_RE.test(time)) throw new MailAiScheduleError('time must be HH:MM');
  if (!isTimeZone(timeZone)) throw new MailAiScheduleError('timeZone must be an IANA time zone');
  await query(
    `INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTING_KEY, JSON.stringify({ time, timeZone })],
  );
  cached = { time, timeZone };
  cachedAt = Date.now();
  // Retries keep their own time; a job that is due already stays due.
  await query('UPDATE mail_ai_jobs SET next_at = $1 WHERE attempts = 0 AND next_at > NOW()', [nextRunAt(cached)]);
  return cached;
}

// Milliseconds the zone is ahead of UTC at this instant.
function zoneOffsetMs(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms)).map(p => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// The instant a wall-clock time in the zone happens. Checked twice, as the offset can change in
// between on the days the clocks change.
function zonedTime(year, month, day, hour, minute, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let ms = wall - zoneOffsetMs(wall, timeZone);
  ms = wall - zoneOffsetMs(ms, timeZone);
  return ms;
}

/** The first run strictly after `now`. */
export function nextRunAt({ time, timeZone }, now = new Date()) {
  const [hour, minute] = time.split(':').map(Number);
  const today = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(now).map(p => [p.type, Number(p.value)]));
  for (let addDays = 0; addDays < 3; addDays++) {
    const at = zonedTime(today.year, today.month, today.day + addDays, hour, minute, timeZone);
    if (at > now.getTime()) return new Date(at);
  }
  throw new Error(`no next run for ${time} in ${timeZone}`);
}
