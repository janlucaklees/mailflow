// The AI server that reads incoming mail in the background (services/mailAi.js), and the state of
// its queue. The server is one for the whole installation, so only an admin sets it up.

import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { query } from '../services/db.js';
import { askDecisions, getMailAiConfig, getPublicMailAiConfig, saveMailAiConfig } from '../services/mailAi.js';
import { getMailAiQueueStatus, resumeMailAiQueue } from '../services/mailAiQueue.js';
import { getMailAiSchedule, saveMailAiSchedule } from '../services/mailAiSchedule.js';

const router = Router();
router.use(requireAuth);

router.get('/status', async (req, res) => {
  const configured = Boolean(await getMailAiConfig());
  const status = await getMailAiQueueStatus();
  const { rows } = await query('SELECT is_admin, ai_enabled FROM users WHERE id = $1', [req.session.userId]);
  // The error can quote the server or name its address, which only an admin sets up.
  // `allowed`: the admin's AI switch for this user, which categorization follows.
  res.json({ configured, allowed: rows[0]?.ai_enabled === true, ...status, lastError: rows[0]?.is_admin ? status.lastError : null });
});

router.get('/config', requireAdmin, async (_req, res) => {
  res.json(await getPublicMailAiConfig());
});

router.put('/config', requireAdmin, async (req, res) => {
  try {
    await saveMailAiConfig(req.body || {});
  } catch (err) {
    if (err.name !== 'MailAiError') throw err;
    return res.status(err.status).json({ error: err.message });
  }
  resumeMailAiQueue();
  res.json(await getPublicMailAiConfig());
});

router.get('/schedule', requireAdmin, async (_req, res) => {
  res.json(await getMailAiSchedule());
});

router.put('/schedule', requireAdmin, async (req, res) => {
  try {
    res.json(await saveMailAiSchedule(req.body || {}));
  } catch (err) {
    if (err.name !== 'MailAiScheduleError') throw err;
    res.status(err.status).json({ error: err.message });
  }
});

router.post('/test', requireAdmin, async (_req, res) => {
  const startedAt = Date.now();
  try {
    await askDecisions({
      state: 'The sky is blue.',
      questions: { test: { instructions: 'Which colour is the sky?', criteria: { blue: 'Blue', green: 'Green' } } },
    });
  } catch (err) {
    if (err.name !== 'MailAiError') throw err;
    return res.status(err.status).json({ error: err.message });
  }
  res.json({ ok: true, ms: Date.now() - startedAt });
});

export default router;
