'use strict';

const express = require('express');
const conferences = require('../services/conferences');
const suggestions = require('../services/suggestions');
const { buildCalendar } = require('../services/calendar');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

/**
 * Attach a function to broadcast conference updates via Socket.io.
 * Set by server after io is created: router.setBroadcast(fn)
 */
let broadcast = () => {};

router.setBroadcast = (fn) => {
  broadcast = fn;
};

/**
 * Reading conference data is open to everyone, including scripts on other sites.
 * Other methods never get CORS headers, so browsers keep blocking cross-site writes.
 */
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.set('Access-Control-Allow-Origin', '*');
  } else if (req.method === 'OPTIONS' && ['GET', 'HEAD'].includes(req.get('Access-Control-Request-Method'))) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD');
    res.set('Access-Control-Allow-Headers', req.get('Access-Control-Request-Headers') || '');
    res.set('Vary', 'Access-Control-Request-Headers');
    return res.status(204).end();
  }
  next();
});

function emitUpdate(reason, conference) {
  try {
    broadcast({ reason, conference, conferences: conferences.list({ includeHidden: false }) });
  } catch (e) {
    console.warn('[socket] broadcast failed:', e.message);
  }
}

/**
 * GET /api/conferences/export
 * Public-friendly raw JSON export for integrations.
 * Query params:
 *  - type=domestic|international
 *  - tag=TAG (exact match)
 *  - since=ISO8601 (filters updatedAt >= since)
 *  - upcoming=1 (excludes ended conferences; dates compared in UTC)
 *  - fields=comma,separated,list (select subset of returned keys)
 *  - format=json|ndjson (default json)
 *  - includeHidden=1 (only honored for authenticated users)
 */
router.get('/export', (req, res) => {
  try {
    // Basic param validation
    const type = req.query.type || undefined;
    if (type && type !== 'domestic' && type !== 'international') {
      return res.status(400).json({ error: 'type は domestic または international です' });
    }

    const includeHidden = req.user && req.query.includeHidden === '1' ? true : false;
    // Load base list (public shape)
    let list = conferences.list({ type, includeHidden });

    // Tag filter
    if (req.query.tag) {
      const tag = String(req.query.tag);
      list = list.filter((c) => (c.tag || '') === tag);
    }

    // Upcoming filter: a conference with no end date can't be known to have ended
    if (req.query.upcoming === '1') {
      const today = new Date().toISOString().slice(0, 10);
      list = list.filter((c) => !c.endDate || c.endDate.slice(0, 10) >= today);
    }

    // Since filter (updatedAt >= since)
    if (req.query.since) {
      const parsed = new Date(String(req.query.since));
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: 'since は ISO 8601 形式で指定してください' });
      }
      // Stored timestamps are UTC "YYYY-MM-DD HH:MM:SS", so compare in that form
      const since = parsed.toISOString().slice(0, 19).replace('T', ' ');
      list = list.filter((c) => {
        const updated = c.updatedAt || c.createdAt || '';
        return updated >= since;
      });
    }

    // Fields selection
    let fields = null;
    if (req.query.fields) {
      fields = String(req.query.fields)
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
      // sanitize: only allow keys present in a sample conference
      const sample = list[0] || conferences.toPublic({ id: null, name: '', type: 'domestic' });
      const allowed = new Set(Object.keys(sample));
      fields = fields.filter((f) => allowed.has(f));
      if (fields.length === 0) fields = null;
    }

    // Format
    const format = (req.query.format || 'json').toLowerCase();
    // A response that may hold hidden records must never reach a shared cache
    res.set('Cache-Control', req.query.includeHidden ? 'private, no-store' : 'public, max-age=60');

    if (format === 'ndjson') {
      res.type('application/x-ndjson');
      // Stream as NDJSON
      for (const item of list) {
        const out = fields ? fields.reduce((acc, f) => ({ ...acc, [f]: item[f] }), {}) : item;
        res.write(JSON.stringify(out) + '\n');
      }
      return res.end();
    }

    // Default: JSON array
    res.json(fields ? list.map((item) => fields.reduce((acc, f) => ({ ...acc, [f]: item[f] }), {})) : list);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/conferences/calendar.ics
 * Public iCalendar feed for calendar apps to subscribe to. Never includes hidden records.
 * Query params:
 *  - type=domestic|international
 *  - include=deadlines|dates (default: both)
 */
router.get('/calendar.ics', (req, res) => {
  try {
    const type = req.query.type || undefined;
    if (type && type !== 'domestic' && type !== 'international') {
      return res.status(400).json({ error: 'type は domestic または international です' });
    }
    const include = req.query.include || 'all';
    if (!['all', 'deadlines', 'dates'].includes(include)) {
      return res.status(400).json({ error: 'include は deadlines または dates です' });
    }
    const label = { domestic: '（国内）', international: '（国際）' }[type] || '';
    const body = buildCalendar(conferences.list({ type, includeHidden: false }), {
      include,
      name: `Upcoming Conferences${label}`,
    });
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Content-Disposition', 'inline; filename="upcoming-conferences.ics"');
    res.type('text/calendar; charset=utf-8').send(body);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/conferences — public list (hidden excluded). Query: type=domestic|international */
router.get('/', (req, res) => {
  try {
    const type = req.query.type || undefined;
    if (type && type !== 'domestic' && type !== 'international') {
      return res.status(400).json({ error: 'type は domestic または international です' });
    }
    // Authenticated users (editors/admins) may request hidden conferences; public cannot
    const includeHidden = req.user && req.query.includeHidden === '1' ? true : false;
    const list = conferences.list({ type, includeHidden });
    if (req.query.includeHidden) res.set('Cache-Control', 'private, no-store');
    res.json({ conferences: list });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/conferences/tags — tags in use with their areas. Hidden records count only for logged-in users. */
router.get('/tags', (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store'); // the same URL answers differently once logged in
    res.json({ tags: conferences.listTags({ includeHidden: !!req.user }) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** GET /api/conferences/:id */
router.get('/:id', (req, res) => {
  try {
    const conf = conferences.getById(parseInt(req.params.id, 10));
    if (!conf) return res.status(404).json({ error: '学会が見つかりません' });
    if (conf.isHidden && !req.user) {
      return res.status(404).json({ error: '学会が見つかりません' });
    }
    if (conf.isHidden) res.set('Cache-Control', 'private, no-store');
    res.json({ conference: conf });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/conferences — create (approved users) */
router.post('/', requireAuth, (req, res) => {
  try {
    const conf = conferences.create(req.body || {}, req.user.id);
    emitUpdate('create', conf);
    res.status(201).json({ conference: conf });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * POST /api/conferences/areas/rename — body: { from, to, merge }. Renames an area in every record.
 * 409 when `to` is already in use, unless merge is true.
 */
router.post('/areas/rename', requireAuth, (req, res) => {
  try {
    const count = suggestions.renameArea(req.body || {}, req.user.id);
    emitUpdate('update', null);
    res.json({ ok: true, count });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** PUT /api/conferences/:id — update */
router.put('/:id', requireAuth, (req, res) => {
  try {
    const conf = conferences.update(parseInt(req.params.id, 10), req.body || {}, req.user.id);
    emitUpdate('update', conf);
    res.json({ conference: conf });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/conferences/:id/hide (admin only) */
router.post('/:id/hide', requireAdmin, (req, res) => {
  try {
    const conf = conferences.setHidden(parseInt(req.params.id, 10), true, req.user.id);
    emitUpdate('hide', conf);
    res.json({ conference: conf });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** POST /api/conferences/:id/unhide (admin only) */
router.post('/:id/unhide', requireAdmin, (req, res) => {
  try {
    const conf = conferences.setHidden(parseInt(req.params.id, 10), false, req.user.id);
    emitUpdate('unhide', conf);
    res.json({ conference: conf });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** DELETE /api/conferences/by-tag/:tag — permanently delete a tag whose records are all hidden or ended (admin only) */
router.delete('/by-tag/:tag', requireAdmin, (req, res) => {
  try {
    const deleted = conferences.deleteHiddenByTag(req.params.tag, req.user.id);
    emitUpdate('delete', null);
    res.json({ ok: true, deletedCount: deleted.length });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/** DELETE /api/conferences/:id — permanent delete (admin only) */
router.delete('/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const deleted = conferences.deleteById(id, req.user.id);
    if (!deleted) return res.status(404).json({ error: '学会が見つかりません' });
    emitUpdate('delete', deleted);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
