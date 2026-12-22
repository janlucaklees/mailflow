// The AI server that reads incoming mail in the background (services/mailAi.js), and the state of
// its queue. The server is one for the whole installation, so only an admin sets it up.

import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { completeJson, getMailAiConfig, getPublicMailAiConfig, saveMailAiConfig } from '../services/mailAi.js';
import { getMailAiQueueStatus, resumeMailAiQueue } from '../services/mailAiQueue.js';

const router = Router();
router.use(requireAuth);

router.get('/status', async (_req, res) => {
  const configured = Boolean(await getMailAiConfig());
  res.json({ configured, ...(await getMailAiQueueStatus()) });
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

router.post('/test', requireAdmin, async (_req, res) => {
  const startedAt = Date.now();
  try {
    await completeJson({
      name: 'connection_test',
      schema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } },
      messages: [{ role: 'user', content: 'Answer with the JSON object {"ok": true}.' }],
      maxTokens: 50,
    });
  } catch (err) {
    if (err.name !== 'MailAiError') throw err;
    return res.status(err.status).json({ error: err.message });
  }
  res.json({ ok: true, ms: Date.now() - startedAt });
});

export default router;
