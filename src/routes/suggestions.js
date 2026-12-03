'use strict';

const crypto = require('crypto');
const express = require('express');
const suggestions = require('../services/suggestions');
const watcher = require('../services/watcher');
const llm = require('../services/llm');
const conferences = require('../services/conferences');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

let broadcast = () => {};
router.setBroadcast = (fn) => {
  broadcast = fn;
};

// Suggestions can quote pasted emails, so they are for logged-in users only
router.use(requireAuth);

/** Reading text costs money per request, so each user gets a modest hourly allowance. */
const TEXT_READS_PER_HOUR = 30;
const textReads = new Map();
function allowTextRead(userId) {
  const now = Date.now();
  const recent = (textReads.get(userId) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (recent.length >= TEXT_READS_PER_HOUR) return false;
  recent.push(now);
  textReads.set(userId, recent);
  return true;
}

function emitUpdate(conference) {
  try {
    broadcast({ reason: 'suggestion', conference, conferences: conferences.list({ includeHidden: false }) });
  } catch (e) {
    console.warn('[socket] broadcast failed:', e.message);
  }
}

/** GET /api/suggestions — waiting suggestions and whether text reading is available */
router.get('/', (_req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json({
      llmEnabled: llm.isEnabled(),
      llmProvider: llm.isEnabled() ? llm.providerLabel() : null,
      watching: watcher.isRunning(),
      lastRun: watcher.lastRun(),
      suggestions: suggestions.listPending(),
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * Reading text can take longer than a proxy waits for a response (nginx gives
 * up after 60 seconds), so it runs in the background: the POST returns a job
 * at once and the page asks for its result. Jobs live in memory for a while.
 */
const JOB_TTL_MS = 10 * 60 * 1000;
const jobs = new Map();

function dropOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id);
}

/** POST /api/suggestions/from-text — body: { text }. Returns 202 { jobId }. */
router.post('/from-text', (req, res) => {
  try {
    dropOldJobs();
    if (!llm.isEnabled()) return res.status(503).json({ error: 'AIによる読み取りが設定されていません（GEMINI_API_KEY）' });
    const text = suggestions.readableText(req.body && req.body.text);
    if ([...jobs.values()].some((job) => job.userId === req.user.id && job.status === 'running')) {
      return res.status(409).json({ error: '前の読み取りがまだ終わっていません' });
    }
    if (!allowTextRead(req.user.id)) {
      return res.status(429).json({ error: `読み取りは1時間に${TEXT_READS_PER_HOUR}回までです` });
    }
    const jobId = crypto.randomUUID();
    const job = { userId: req.user.id, status: 'running', createdAt: Date.now() };
    jobs.set(jobId, job);
    suggestions.fromText(text, req.user.id).then(
      (result) => Object.assign(job, { status: 'done', result }),
      (err) => Object.assign(job, { status: 'failed', error: { status: err.status || 500, message: err.message } })
    );
    res.status(202).json({ jobId });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/suggestions/from-text/:jobId — { status: 'running' } until done, then the result */
router.get('/from-text/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.userId !== req.user.id) return res.status(404).json({ error: '読み取りの記録が見つかりません' });
  res.set('Cache-Control', 'private, no-store');
  if (job.status === 'running') return res.json({ status: 'running' });
  if (job.status === 'failed') return res.status(job.error.status).json({ status: 'failed', error: job.error.message });
  return res.json({ status: 'done', ...job.result });
});

/** POST /api/suggestions/check — run the website check now (admin only) */
router.post('/check', requireAdmin, (_req, res) => {
  if (watcher.isRunning()) return res.status(409).json({ error: 'サイトの確認を実行中です' });
  watcher.runAll().catch((err) => console.error('[watcher] manual run failed:', err.message));
  res.status(202).json({ started: true });
});

/** POST /api/suggestions/:id/apply — apply as suggested */
router.post('/:id/apply', (req, res) => {
  try {
    const conference = suggestions.apply(parseInt(req.params.id, 10), req.user.id);
    emitUpdate(conference);
    res.json({ conference });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/suggestions/:id/applied — mark one applied after it was saved through the form */
router.post('/:id/applied', (req, res) => {
  try {
    res.json({ suggestion: suggestions.resolve(parseInt(req.params.id, 10), 'applied', req.user.id) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/suggestions/:id/dismiss — turn it down; the same suggestion is not made again */
router.post('/:id/dismiss', (req, res) => {
  try {
    res.json({ suggestion: suggestions.resolve(parseInt(req.params.id, 10), 'dismissed', req.user.id) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
