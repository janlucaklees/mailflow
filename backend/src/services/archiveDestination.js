import { query } from './db.js';
import { insertFolderRow } from '../utils/mailUtils.js';

export const ARCHIVE_GRANULARITIES = ['none', 'year', 'month'];

// The subfolder of the archive a message goes to: '2025' or '2025/03', in the server's local
// time. Null when the account archives into one folder or the message has no usable date.
export function archiveSubpath(date, granularity) {
  if (granularity !== 'year' && granularity !== 'month') return null;
  if (date == null) return null;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const year = String(d.getFullYear());
  return granularity === 'year' ? year : `${year}/${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function datesOf(messages) {
  const dates = new Map(messages.filter(m => m.date !== undefined).map(m => [m.id, m.date]));
  const missing = messages.filter(m => m.date === undefined).map(m => m.id);
  if (missing.length) {
    const result = await query('SELECT id, date FROM messages WHERE id = ANY($1::uuid[])', [missing]);
    for (const row of result.rows) dates.set(row.id, row.date);
  }
  return dates;
}

// Each segment is created under its parent's REAL path, so the server's delimiter and namespace
// apply (INBOX.Archive.2025.03 on a dot-delimited server), the same way the folder-create route
// nests a new folder. A folder MailFlow already lists is used without a round trip.
async function ensureSubfolder(imapManager, account, archiveFolder, subpath, known) {
  let parent = archiveFolder;
  for (const segment of subpath.split('/')) {
    const requested = `${parent}/${segment}`;
    if (!known.has(requested)) {
      const delimiter = (await query(
        'SELECT delimiter FROM folders WHERE account_id = $1 AND path = $2', [account.id, parent]
      )).rows[0]?.delimiter;
      const candidate = delimiter ? `${parent}${delimiter}${segment}` : null;
      const listed = candidate !== null && (await query(
        'SELECT path FROM folders WHERE account_id = $1 AND path = $2', [account.id, candidate]
      )).rows.length > 0;
      if (listed) {
        known.set(requested, { path: candidate, added: false });
      } else {
        const { path } = await imapManager.ensureFolder(account, requested, { resolvePath: true });
        await insertFolderRow(account.id, path, segment);
        known.set(requested, { path, added: true });
      }
    }
    parent = known.get(requested).path;
  }
  return parent;
}

// Where each message of one account goes when it is archived into `archiveFolder`:
// { groups: Map<destination path, messages>, failed: messages }. A message whose subfolder
// could not be created is in `failed` and must stay where it is: filing it anywhere else would
// put it somewhere the user did not ask for. Gmail's All Mail has no subfolders. The setting is
// read from the database: the engine's account objects live as long as the connection does, so a
// change made in the settings would otherwise reach inbox rules only after a reconnect.
export async function planArchiveDestinations(imapManager, account, archiveFolder, messages, { allMail = false } = {}) {
  if (allMail) return { groups: new Map([[archiveFolder, messages]]), failed: [] };
  const granularity = (await query(
    'SELECT archive_granularity FROM email_accounts WHERE id = $1', [account.id]
  )).rows[0]?.archive_granularity;
  if (granularity !== 'year' && granularity !== 'month') {
    return { groups: new Map([[archiveFolder, messages]]), failed: [] };
  }

  const dates = await datesOf(messages);
  const bySubpath = new Map();
  for (const message of messages) {
    const subpath = archiveSubpath(dates.get(message.id), granularity);
    if (!bySubpath.has(subpath)) bySubpath.set(subpath, []);
    bySubpath.get(subpath).push(message);
  }

  const groups = new Map();
  const failed = [];
  const known = new Map();
  for (const [subpath, group] of bySubpath) {
    let destination = archiveFolder;
    if (subpath !== null) {
      try {
        destination = await ensureSubfolder(imapManager, account, archiveFolder, subpath, known);
      } catch (err) {
        console.error(`Archive: could not create ${archiveFolder}/${subpath} for account ${account.id}: ${err.message}`);
        failed.push(...group);
        continue;
      }
    }
    groups.set(destination, [...(groups.get(destination) || []), ...group]);
  }

  if ([...known.values()].some(f => f.added)) {
    imapManager.broadcast({ type: 'folders_synced', accountId: account.id }, account.user_id);
  }
  return { groups, failed };
}
