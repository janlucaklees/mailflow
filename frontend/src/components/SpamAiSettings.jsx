import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.js';
import { mailAiApi } from '../utils/spamApi.js';

// The AI check of the advanced spam filter: how it is doing, and the server it asks, which an admin
// sets up once for the installation. The filter itself is switched on per account.

const inputStyle = {
  width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 8, fontSize: 13,
  border: '1px solid var(--border)', background: 'var(--bg-input, transparent)', color: 'var(--text-primary)',
};
const buttonStyle = {
  padding: '7px 14px', borderRadius: 8, border: '1px solid var(--border)', cursor: 'pointer',
  background: 'transparent', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600,
};
const helpStyle = { fontSize: 12.5, color: 'var(--text-secondary)' };

export default function SpamAiSettings() {
  const { t } = useTranslation();
  const isAdmin = useStore(s => !!s.user?.isAdmin);
  const addNotification = useStore(s => s.addNotification);
  const anyAccount = useStore(s => s.accounts.some(a => a.antispam_enabled && a.advanced_spam_enabled));
  const [server, setServer] = useState(null);
  const [status, setStatus] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    mailAiApi.getStatus().then(s => { if (alive) setStatus(s); }).catch(() => {});
    if (isAdmin) mailAiApi.getConfig().then(c => { if (alive) setServer(c); }).catch(() => {});
    if (isAdmin) mailAiApi.getSchedule().then(s => { if (alive) setSchedule(s); }).catch(() => {});
    return () => { alive = false; };
  }, [isAdmin]);

  const run = async (action) => {
    setBusy(true);
    try {
      addNotification({ type: 'ok', title: await action() });
    } catch (err) {
      addNotification({ type: 'error', title: err.message });
    } finally {
      setBusy(false);
    }
  };

  const saveServer = () => run(async () => {
    setServer(await mailAiApi.saveConfig(server));
    setStatus(await mailAiApi.getStatus());
    return t('spam.saved');
  });
  // Saved in the zone of the browser, which is the admin's, not the server's.
  const saveSchedule = () => run(async () => {
    setSchedule(await mailAiApi.saveSchedule({ time: schedule.time, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
    return t('spam.saved');
  });
  const testServer = () => run(async () => t('spam.ai.testOk', { seconds: ((await mailAiApi.test()).ms / 1000).toFixed(1) }));

  const field = (key, label, extra) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
      {label}
      <input value={server[key]} onChange={e => setServer({ ...server, [key]: e.target.value })}
        spellCheck={false} autoComplete="off" style={inputStyle} {...extra} />
    </label>
  );

  return (
    <div style={{ borderTop: '1px solid var(--border-subtle)', marginTop: 8, padding: '14px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontWeight: 600, fontSize: 14 }}>{t('spam.ai.title')}</div>
      <div style={helpStyle}>{t('spam.ai.help')}</div>

      {!anyAccount && <div style={helpStyle}>{t('spam.ai.noAccount')}</div>}
      {status && !status.configured && <div style={helpStyle}>{t('spam.ai.noServer')}</div>}
      {status?.waiting > 0 && <div style={helpStyle}>{t('spam.ai.waiting', { n: status.waiting })}</div>}
      {status?.lastError && <div style={{ fontSize: 12.5, color: 'var(--danger, #dc2626)' }}>{status.lastError}</div>}

      {server && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 6 }}>
          <div style={helpStyle}>{t('spam.ai.serverHelp')}</div>
          {field('baseUrl', t('spam.ai.baseUrl'), { placeholder: 'http://ai.example:11434/v1' })}
          {field('model', t('spam.ai.model'))}
          {field('apiKey', t('spam.ai.apiKey'), { type: 'password', autoComplete: 'new-password' })}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={saveServer} disabled={busy} style={buttonStyle}>{t('spam.save')}</button>
            <button type="button" onClick={testServer} disabled={busy || !status?.configured} style={buttonStyle}>{t('spam.ai.test')}</button>
          </div>
        </div>
      )}

      {schedule && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            {t('spam.ai.scheduleTime')}
            <input type="time" value={schedule.time} required onChange={e => setSchedule({ ...schedule, time: e.target.value })}
              style={{ ...inputStyle, width: 'auto' }} />
            <button type="button" onClick={saveSchedule} disabled={busy || !schedule.time} style={buttonStyle}>{t('spam.save')}</button>
          </label>
          <div style={helpStyle}>{t('spam.ai.scheduleHelp', { timeZone: schedule.timeZone })}</div>
        </div>
      )}
    </div>
  );
}
