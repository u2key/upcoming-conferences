'use strict';

const { EventEmitter } = require('events');

/**
 * Suggested changes to conferences, from pasted text or from watching websites.
 * Nothing here changes a conference until a person applies the suggestion,
 * and applying goes through the normal create/update path, so it is validated
 * and logged like any edit.
 */

const crypto = require('crypto');
const { getDb } = require('../db/database');
const conferences = require('./conferences');
const llm = require('./llm');

const KINDS = ['text', 'next_url', 'page_update', 'tagging'];
const DATE_FIELDS = ['applicationDeadline', 'abstractDeadline', 'manuscriptDeadline', 'startDate', 'endDate'];
// An update only touches facts about the edition; identity fields stay as they are
const UPDATE_FIELDS = { text: [...DATE_FIELDS, 'location', 'website'], page_update: [...DATE_FIELDS, 'location'] };
const MAX_TEXT_LENGTH = 30000;

function failure(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const validDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
};
const shortText = (value, max) => (typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null);
const httpUrl = (value) => {
  const text = shortText(value, 500);
  try {
    return text && /^https?:$/.test(new URL(text).protocol) ? text : null;
  } catch {
    return null;
  }
};

/** A model's proposal turned into validated conference fields; anything invalid is dropped. */
function sanitize(proposal) {
  const fields = {
    name: shortText(proposal.name, 200),
    type: ['domestic', 'international'].includes(proposal.type) ? proposal.type : null,
    applicationDeadline: validDate(proposal.application_deadline),
    abstractDeadline: validDate(proposal.abstract_deadline),
    manuscriptDeadline: validDate(proposal.manuscript_deadline),
    startDate: validDate(proposal.start_date),
    endDate: validDate(proposal.end_date),
    location: shortText(proposal.location, 200),
    website: httpUrl(proposal.website),
    tag: shortText(proposal.tag, 100),
    areas: null,
  };
  if (Array.isArray(proposal.areas) && proposal.areas.length) {
    try {
      fields.areas = conferences.normalizeAreas(proposal.areas).split(',').filter(Boolean);
    } catch {
      fields.areas = null; // too many or too long: leave them to a person
    }
  }
  if (fields.startDate && fields.endDate && fields.endDate < fields.startDate) fields.endDate = null;
  for (const key of Object.keys(fields)) if (fields[key] === null) delete fields[key];
  return {
    existingId: Number.isInteger(proposal.existing_id) ? proposal.existing_id : null,
    fields,
    evidence: typeof proposal.evidence === 'string' ? proposal.evidence.slice(0, 300) : '',
  };
}

const sameValue = (a, b) => (Array.isArray(a) || Array.isArray(b) ? (a || []).join(',') === (b || []).join(',') : (a || '') === (b || ''));

/**
 * Venues are written many ways: "Las Vegas, NV" and "Las Vegas, NV, USA" are
 * the same place. Treat one containing the other, ignoring case, spacing and
 * punctuation, as no change.
 */
const squash = (text) => String(text || '').toLowerCase().replace(/[\s.,、。・;:()（）\-]/g, '');
function sameLocation(a, b) {
  const x = squash(a);
  const y = squash(b);
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

/** Fields of `fields` that differ from the conference, limited to what this kind may change. */
function changesFor(current, fields, kind) {
  const changes = {};
  for (const key of UPDATE_FIELDS[kind] || UPDATE_FIELDS.text) {
    if (fields[key] === undefined || sameValue(fields[key], current[key])) continue;
    if (key === 'location' && sameLocation(fields[key], current[key])) continue;
    changes[key] = fields[key];
  }
  return changes;
}

function fingerprintOf(kind, conferenceId, payload) {
  const ordered = Object.fromEntries(Object.entries(payload.fields).sort(([a], [b]) => a.localeCompare(b)));
  return crypto.createHash('sha256').update(JSON.stringify([kind, conferenceId, ordered])).digest('hex');
}

/**
 * Store a suggestion unless the same one is already waiting or was turned down.
 * @returns {object|null} the stored suggestion, or null when it was a duplicate
 */
/**
 * Tells listeners (the socket server) that suggestions or the site check
 * changed. Carries a reason only, never content: signed-in pages fetch the rest.
 */
const changes = new EventEmitter();
changes.setMaxListeners(0);
const changed = (reason) => changes.emit('change', reason);

function store({ kind, conferenceId = null, fields, source = '', evidence = '', userId = null, againAfterDismissal = false }) {
  if (!KINDS.includes(kind)) throw new Error(`unknown suggestion kind: ${kind}`);
  const payload = { fields };
  const fingerprint = fingerprintOf(kind, conferenceId, payload);
  const db = getDb();
  const statuses = againAfterDismissal ? `('pending')` : `('pending', 'dismissed')`;
  const seen = db.prepare(`SELECT id FROM suggestions WHERE fingerprint = ? AND status IN ${statuses}`).get(fingerprint);
  if (seen) return null;
  const result = db
    .prepare(
      `INSERT INTO suggestions (kind, conference_id, payload, source, evidence, fingerprint, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(kind, conferenceId, JSON.stringify(payload), source, evidence, fingerprint, userId);
  changed('created');
  return getById(result.lastInsertRowid);
}

/**
 * Turn a sanitized proposal into a suggestion: changes to a known conference,
 * or a new one. Proposals that change nothing, or would duplicate an existing
 * conference, are skipped.
 */
/**
 * Whether a conference has already started (or, without a start date, ended):
 * a new one like that is never worth suggesting, and is usually last year's
 * edition read off a page by mistake.
 */
function startsInPast(fields) {
  const date = fields && (fields.startDate || fields.endDate);
  return !!date && String(date).slice(0, 10) < new Date().toISOString().slice(0, 10);
}

/** The year an edition is held, from its dates or else a year in its name; null when neither tells. */
function editionYear(conf) {
  const fromDate = /^(\d{4})/.exec(conf.startDate || conf.endDate || '');
  if (fromDate) return Number(fromDate[1]);
  const fromName = /(?<!\d)(20\d{2})(?!\d)/.exec(conf.name || '');
  return fromName ? Number(fromName[1]) : null;
}

function suggestFromProposal(proposal, { kind, source = '', userId = null, targetId = null }) {
  const { existingId, fields, evidence } = sanitize(proposal);
  const id = targetId ?? existingId;
  const current = id != null ? conferences.getById(id) : null;
  if (current) {
    const changes = changesFor(current, fields, kind);
    if (!Object.keys(changes).length) return null;
    return store({ kind, conferenceId: current.id, fields: changes, source, evidence, userId });
  }
  if (targetId != null || !fields.name) return null;
  if (startsInPast(fields)) return null;
  const all = conferences.list({ includeHidden: true });
  // Many series keep one address and rewrite it every year: the same website is
  // the same conference only when the years agree (or one can't be told)
  const year = editionYear(fields);
  const duplicate = all.some(
    (c) =>
      c.name.toLowerCase() === fields.name.toLowerCase() ||
      (fields.website && c.website === fields.website && (year == null || editionYear(c) == null || editionYear(c) === year))
  );
  if (duplicate) return null;
  // Areas belong to the tag; a new edition of a known series takes them from there
  if (fields.tag && all.some((c) => c.tag === fields.tag)) delete fields.areas;
  return store({ kind, fields, source, evidence, userId });
}

/** Compact records the model can match a document against. */
function knownConferences() {
  return conferences.list({ includeHidden: true }).map((c) => ({
    id: c.id,
    name: c.name,
    tag: c.tag,
    startDate: c.startDate,
    endDate: c.endDate,
    website: c.website,
  }));
}

/** Read pasted text (an email, a page) and store what it would change. */
/** The text to read, trimmed; throws a 400 when it is empty or too long. */
function readableText(text) {
  const document = typeof text === 'string' ? text.trim() : '';
  if (!document) throw failure('文章を入力してください', 400);
  if (document.length > MAX_TEXT_LENGTH) throw failure(`文章は${MAX_TEXT_LENGTH}文字までです`, 400);
  return document;
}

async function fromText(text, userId) {
  const document = readableText(text);
  const proposals = await llm.extractConferences({ document, known: knownConferences() });
  const created = [];
  for (const proposal of proposals) {
    const suggestion = suggestFromProposal(proposal, { kind: 'text', source: '貼り付けた文章', userId });
    if (suggestion) created.push(suggestion);
  }
  return { created, found: proposals.length, model: proposals.model };
}

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    conferenceId: row.conference_id,
    fields: JSON.parse(row.payload).fields,
    source: row.source,
    evidence: row.evidence,
    status: row.status,
    createdAt: row.created_at,
  };
}

function getById(id) {
  return toPublic(getDb().prepare('SELECT * FROM suggestions WHERE id = ?').get(id));
}

/** Waiting suggestions, each with the conference as it is now. Ones whose conference is gone are dropped. */
function listPending() {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM suggestions WHERE status = 'pending' ORDER BY id DESC`).all();
  const result = [];
  for (const row of rows) {
    const suggestion = toPublic(row);
    const dismiss = () => db.prepare(`UPDATE suggestions SET status = 'dismissed', resolved_at = datetime('now') WHERE id = ?`).run(row.id);
    if (suggestion.conferenceId != null) {
      suggestion.current = conferences.getById(suggestion.conferenceId);
      if (!suggestion.current) {
        dismiss();
        continue;
      }
    } else if (startsInPast(suggestion.fields)) {
      // A new conference that has started meanwhile (or was suggested with past dates) is out of date
      dismiss();
      continue;
    }
    result.push(suggestion);
  }
  return result;
}

function pendingOrFail(id) {
  const suggestion = getById(id);
  if (!suggestion) throw failure('提案が見つかりません', 404);
  if (suggestion.status !== 'pending') throw failure('この提案は処理済みです', 409);
  return suggestion;
}

function resolve(id, status, userId) {
  pendingOrFail(id);
  getDb()
    .prepare(`UPDATE suggestions SET status = ?, resolved_by = ?, resolved_at = datetime('now') WHERE id = ?`)
    .run(status, userId, id);
  changed(status);
  return getById(id);
}

/** Apply as suggested. A new conference needs its type; without one, the form is the way. */
function apply(id, userId) {
  const suggestion = pendingOrFail(id);
  let conference;
  if (suggestion.conferenceId != null) {
    conference = conferences.update(suggestion.conferenceId, suggestion.fields, userId);
  } else {
    if (!suggestion.fields.type) {
      throw failure('国内・国際の区分が分かりません。「フォームで確認」から区分を選んで登録してください', 400);
    }
    conference = conferences.create(suggestion.fields, userId);
  }
  resolve(id, 'applied', userId);
  return conference;
}

const TAGGING_ASK_AGAIN_DAYS = 30;
const MAX_SERIES_PER_ASK = 60;
const MAX_UNTAGGED_PER_ASK = 40;

/**
 * Ask the AI for areas of series that have none and tags for conferences
 * without one, and store what it proposes as 'tagging' suggestions.
 * Targets with a waiting suggestion are left out; a turned-down one may be
 * suggested again. The daily check (`fromWatcher`) skips what it asked
 * within the last 30 days, so it doesn't repeat itself every day.
 */
async function suggestTagging({ userId = null, purpose = 'read', fromWatcher = false } = {}) {
  const db = getDb();
  const all = conferences.list({ includeHidden: true });
  const tags = conferences.listTags({ includeHidden: true });
  const vocabulary = [...new Set(tags.flatMap((t) => t.areas))].sort();
  const handled = new Set(
    db.prepare(`SELECT source FROM suggestions WHERE kind = 'tagging' AND status = 'pending'`).all().map((r) => r.source)
  );
  const recentlyAsked = new Set(
    fromWatcher
      ? db.prepare(`SELECT key FROM tagging_asked WHERE asked_at >= datetime('now', ?)`).all(`-${TAGGING_ASK_AGAIN_DAYS} days`).map((r) => r.key)
      : []
  );
  const open = (key) => !handled.has(`tagging:${key}`) && !recentlyAsked.has(key);
  const byDate = (a, b) => (b.startDate || b.endDate || '').localeCompare(a.startDate || a.endDate || '');

  const series = tags
    .filter((t) => !t.areas.length && open(`tag:${t.tag}`))
    .slice(0, MAX_SERIES_PER_ASK)
    .map((t) => {
      const editions = all.filter((c) => c.tag === t.tag).sort(byDate);
      return { tag: t.tag, names: editions.slice(0, 5).map((c) => c.name), website: (editions.find((c) => c.website) || {}).website || '' };
    });
  const untagged = all
    .filter((c) => !c.tag && open(`conf:${c.id}`))
    .slice(0, MAX_UNTAGGED_PER_ASK)
    .map((c) => ({ id: c.id, name: c.name, type: c.type, website: c.website }));
  if (!series.length && !untagged.length) return { created: [], found: 0, model: null, nothingToAsk: true };

  const answer = await llm.suggestTagging({
    series,
    untagged,
    tags: tags.map((t) => t.tag),
    areas: vocabulary,
    purpose,
  });
  const ask = db.prepare(`INSERT INTO tagging_asked (key) VALUES (?) ON CONFLICT(key) DO UPDATE SET asked_at = datetime('now')`);
  for (const s of series) ask.run(`tag:${s.tag}`);
  for (const c of untagged) ask.run(`conf:${c.id}`);

  const created = [];
  const asked = new Set(series.map((s) => s.tag));
  for (const { tag, areas } of answer.seriesAreas) {
    if (!asked.has(tag)) continue; // only the series that were asked about
    let normalized;
    try {
      normalized = conferences.normalizeAreas(Array.isArray(areas) ? areas : []).split(',').filter(Boolean);
    } catch {
      continue;
    }
    if (!normalized.length) continue;
    const editions = all.filter((c) => c.tag === tag).sort(byDate);
    // Areas belong to the tag: applying to one edition sets them for the series
    const stored = store({
      kind: 'tagging',
      conferenceId: editions[0].id,
      fields: { areas: normalized },
      source: `tagging:tag:${tag}`,
      evidence: `タグ「${tag}」の全${editions.length}件に反映されます`,
      userId,
      againAfterDismissal: true,
    });
    if (stored) created.push(stored);
  }
  const askedIds = new Set(untagged.map((c) => c.id));
  for (const { id, tag } of answer.conferenceTags) {
    const value = shortText(tag, 100);
    if (!askedIds.has(id) || !value || value === conferences.UNSET_AREA) continue;
    const series = tags.find((t) => t.tag === value);
    const stored = store({
      kind: 'tagging',
      conferenceId: id,
      fields: { tag: value },
      source: `tagging:conf:${id}`,
      evidence: series ? `既存のシリーズ「${value}」（${series.count}件）に加わります` : '新しいタグです',
      userId,
      againAfterDismissal: true,
    });
    if (stored) created.push(stored);
  }
  return { created, found: answer.seriesAreas.length + answer.conferenceTags.length, model: answer.model };
}

module.exports = {
  editionYear,
  startsInPast,
  changes,
  changed,
  KINDS,
  MAX_TEXT_LENGTH,
  readableText,
  sanitize,
  suggestFromProposal,
  knownConferences,
  fromText,
  suggestTagging,
  listPending,
  getById,
  apply,
  resolve,
};
