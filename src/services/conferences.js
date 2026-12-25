'use strict';

const { getDb } = require('../db/database');
const audit = require('./audit');

const COLUMNS = [
  'id',
  'name',
  'type',
  'application_deadline',
  'abstract_deadline',
  'manuscript_deadline',
  'start_date',
  'end_date',
  'website',
  'tag',
  'areas',
  'location',
  'is_hidden',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
];

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    applicationDeadline: row.application_deadline,
    abstractDeadline: row.abstract_deadline,
    manuscriptDeadline: row.manuscript_deadline,
    startDate: row.start_date,
    endDate: row.end_date,
    website: row.website || '',
    tag: row.tag || '',
    areas: row.areas ? row.areas.split(',') : [],
    location: row.location,
    isHidden: !!row.is_hidden,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Label the list page uses for conferences with no area, so no area may take this name. */
const UNSET_AREA = '未設定';
const MAX_AREAS = 10;
const MAX_AREA_LENGTH = 50;

/**
 * Normalize areas from a comma separated string or an array into the stored
 * comma separated form. Japanese commas are accepted, since people type them.
 */
function normalizeAreas(value) {
  const list = Array.isArray(value) ? value : [value ?? ''];
  const areas = [
    ...new Set(
      list
        .flatMap((item) => String(item).split(/[,、，]/))
        .map((area) => area.trim())
        .filter(Boolean)
    ),
  ];
  const invalid = (message) => {
    const err = new Error(message);
    err.status = 400;
    return err;
  };
  if (areas.length > MAX_AREAS) throw invalid(`分野は${MAX_AREAS}個までです`);
  if (areas.some((area) => area.length > MAX_AREA_LENGTH)) {
    throw invalid(`分野名は${MAX_AREA_LENGTH}文字までです`);
  }
  if (areas.includes(UNSET_AREA)) throw invalid(`「${UNSET_AREA}」は分野名に使えません`);
  return areas.join(',');
}

function rowFromInput(data) {
  const abstract_deadline = data.abstractDeadline || data.abstract_deadline || null;
  const manuscript_deadline = data.manuscriptDeadline || data.manuscript_deadline || null;
  let application_deadline = data.applicationDeadline || data.application_deadline || null;

  // If no application deadline was given, default it to the earlier of the
  // abstract/manuscript deadlines (whichever is set).
  if (!application_deadline) {
    const candidates = [abstract_deadline, manuscript_deadline].filter(Boolean);
    if (candidates.length) {
      application_deadline = candidates.sort()[0];
    }
  }

  return {
    name: (data.name || '').trim(),
    type: data.type,
    application_deadline,
    abstract_deadline,
    manuscript_deadline,
    start_date: data.startDate || data.start_date || null,
    end_date: data.endDate || data.end_date || null,
    website: (data.website || data.website || '').trim(),
    tag: (data.tag || data.tag || '').trim(),
    areas: normalizeAreas(data.areas),
    location: (data.location || '').trim(),
  };
}

function validate(fields) {
  if (!fields.name) {
    const err = new Error('学会名は必須です');
    err.status = 400;
    throw err;
  }
  if (fields.type !== 'domestic' && fields.type !== 'international') {
    const err = new Error('type は domestic または international である必要があります');
    err.status = 400;
    throw err;
  }
}

function getRaw(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM conferences WHERE id = ?').get(id);
}

function getById(id) {
  return toPublic(getRaw(id));
}

/**
 * List conferences.
 * @param {{ type?: string, includeHidden?: boolean }} opts
 */
function list({ type, includeHidden = false } = {}) {
  const db = getDb();
  const clauses = [];
  const params = [];

  if (type) {
    clauses.push('type = ?');
    params.push(type);
  }
  if (!includeHidden) {
    clauses.push('is_hidden = 0');
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT * FROM conferences ${where}
       ORDER BY
         CASE WHEN application_deadline IS NULL OR application_deadline = '' THEN 1 ELSE 0 END,
         application_deadline ASC,
         name ASC`
    )
    .all(...params);

  return rows.map(toPublic);
}

/** Areas of a tag's other records, or null if it has none. Records sharing a tag share their areas. */
function tagAreasOf(tag, excludeId) {
  if (!tag) return null;
  const row = getDb().prepare('SELECT areas FROM conferences WHERE tag = ? AND id <> ? LIMIT 1').get(tag, excludeId ?? -1);
  return row ? row.areas : null;
}

/** Give a tag's other records these areas, logging each so it can be rolled back. */
function syncTagAreas(tag, areas, id, userId) {
  if (!tag) return;
  const db = getDb();
  const others = db.prepare('SELECT * FROM conferences WHERE tag = ? AND id <> ? AND areas <> ?').all(tag, id, areas);
  for (const before of others) {
    db.prepare(`UPDATE conferences SET areas = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(
      areas,
      userId,
      before.id
    );
    audit.logOperation({
      conferenceId: before.id,
      userId,
      action: 'update',
      beforeData: before,
      afterData: getRaw(before.id),
    });
  }
}

/** Tags in use with their areas and record count. Without includeHidden, hidden records don't count or reveal a tag. */
function listTags({ includeHidden = false } = {}) {
  const hidden = includeHidden ? '' : 'AND is_hidden = 0';
  return getDb()
    .prepare(`SELECT tag, MIN(areas) AS areas, COUNT(*) AS count FROM conferences WHERE tag <> '' ${hidden} GROUP BY tag ORDER BY tag`)
    .all()
    .map((r) => ({ tag: r.tag, areas: r.areas ? r.areas.split(',') : [], count: r.count }));
}

/** Areas in use, hidden records included, each with its series (tags) and the names of its untagged conferences. */
function listAreas() {
  const areas = new Map();
  for (const conf of list({ includeHidden: true })) {
    for (const area of conf.areas) {
      if (!areas.has(area)) areas.set(area, { area, tags: new Set(), untagged: [] });
      if (conf.tag) areas.get(area).tags.add(conf.tag);
      else areas.get(area).untagged.push(conf.name);
    }
  }
  return [...areas.values()]
    .map((a) => ({ ...a, tags: [...a.tags].sort() }))
    .sort((a, b) => a.area.localeCompare(b.area, 'ja'));
}

/**
 * What replacing the areas `from` with `to` (or dropping them, without `to`)
 * would do: the raw rows it changes with their new areas. `emptied` tells
 * whether a record would be left without any area.
 */
function planAreaChange(from, to) {
  const changes = [];
  for (const row of getDb().prepare(`SELECT * FROM conferences WHERE areas <> '' ORDER BY id`).all()) {
    const before = row.areas.split(',');
    if (!before.some((area) => from.includes(area))) continue;
    const after = [...new Set(before.map((area) => (from.includes(area) ? to : area)).filter(Boolean))];
    changes.push({ row, areas: after.join(',') });
  }
  return { changes, emptied: changes.some((c) => !c.areas) };
}

/**
 * Merge areas into one, or drop them, in every record (hidden ones too), each
 * logged like an edit. A tag's records share their areas, so they stay in step.
 * @returns {number} how many records changed
 */
function replaceAreas(from, to, userId) {
  const db = getDb();
  return db.transaction(() => {
    const { changes, emptied } = planAreaChange(from, to);
    if (emptied) {
      const err = new Error('分野がなくなる学会があるため廃止できません');
      err.status = 409;
      throw err;
    }
    const update = db.prepare(`UPDATE conferences SET areas = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`);
    for (const { row, areas } of changes) {
      update.run(areas, userId, row.id);
      audit.logOperation({ conferenceId: row.id, userId, action: 'update', beforeData: row, afterData: getRaw(row.id) });
    }
    return changes.length;
  })();
}

/**
 * Create a conference and write an audit log entry.
 * With no areas given, it takes those of its tag. Given areas apply to the whole tag.
 */
function create(data, userId) {
  const fields = rowFromInput(data);
  validate(fields);
  if (data.areas === undefined) fields.areas = tagAreasOf(fields.tag) ?? fields.areas;

  const db = getDb();
  return db.transaction(() => {
  const result = db
    .prepare(
      `INSERT INTO conferences
         (name, type, application_deadline, abstract_deadline, manuscript_deadline,
          start_date, end_date, website, tag, areas, location, is_hidden, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      fields.name,
      fields.type,
      fields.application_deadline,
      fields.abstract_deadline,
      fields.manuscript_deadline,
      fields.start_date,
      fields.end_date,
      fields.website,
      fields.tag,
      fields.areas,
      fields.location,
      0,
      userId,
      userId
    );

  const created = getRaw(result.lastInsertRowid);
  audit.logOperation({
    conferenceId: created.id,
    userId,
    action: 'create',
    beforeData: null,
    afterData: created,
  });
  syncTagAreas(fields.tag, fields.areas, created.id, userId);

  return toPublic(created);
  })();
}

/**
 * Update conference fields and write audit log.
 */
function update(id, data, userId) {
  const existing = getRaw(id);
  if (!existing) {
    const err = new Error('学会が見つかりません');
    err.status = 404;
    throw err;
  }

  const fields = rowFromInput({ ...toPublic(existing), ...data });
  // Keep type from input if provided, else existing
  if (data.type) fields.type = data.type;
  validate(fields);
  // Moving to another tag without naming areas means taking that tag's
  if (data.areas === undefined && fields.tag !== existing.tag) {
    fields.areas = tagAreasOf(fields.tag, id) ?? fields.areas;
  }

  const db = getDb();
  return db.transaction(() => {
  db.prepare(
    `UPDATE conferences SET
       name = ?, type = ?,
       application_deadline = ?, abstract_deadline = ?, manuscript_deadline = ?,
     start_date = ?, end_date = ?, website = ?, tag = ?, areas = ?, location = ?,
       updated_by = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(
    fields.name,
    fields.type,
    fields.application_deadline,
    fields.abstract_deadline,
    fields.manuscript_deadline,
    fields.start_date,
    fields.end_date,
    fields.website,
    fields.tag,
    fields.areas,
    fields.location,
    userId,
    id
  );

  const updated = getRaw(id);
  audit.logOperation({
    conferenceId: id,
    userId,
    action: 'update',
    beforeData: existing,
    afterData: updated,
  });
  syncTagAreas(fields.tag, fields.areas, id, userId);

  return toPublic(updated);
  })();
}

/**
 * Hide or unhide a conference.
 */
function setHidden(id, isHidden, userId) {
  const existing = getRaw(id);
  if (!existing) {
    const err = new Error('学会が見つかりません');
    err.status = 404;
    throw err;
  }

  const db = getDb();
  db.prepare(
    `UPDATE conferences SET is_hidden = ?, updated_by = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(isHidden ? 1 : 0, userId, id);

  const updated = getRaw(id);
  audit.logOperation({
    conferenceId: id,
    userId,
    action: isHidden ? 'hide' : 'unhide',
    beforeData: existing,
    afterData: updated,
  });

  return toPublic(updated);
}

/**
 * Restore conference state from a snapshot (used by rollback).
 * Does not itself write a new log — caller (audit.rollback) does.
 * Areas belong to the tag, so undoing an unrelated edit must not bring back
 * old ones: only `areasChanged`, an undo of an areas edit, restores them.
 */
function restoreFromSnapshot(snapshot, userId, { areasChanged = false } = {}) {
  if (!snapshot || !snapshot.id) {
    const err = new Error('不正なスナップショットです');
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const existing = getRaw(snapshot.id);

  if (existing) {
    const areas =
      areasChanged && snapshot.tag === existing.tag && snapshot.areas !== undefined
        ? snapshot.areas
        : tagAreasOf(snapshot.tag, snapshot.id) ?? snapshot.areas ?? existing.areas;
    db.prepare(
      `UPDATE conferences SET
         name = ?, type = ?,
         application_deadline = ?, abstract_deadline = ?, manuscript_deadline = ?,
       start_date = ?, end_date = ?, website = ?, tag = ?, areas = ?, location = ?, is_hidden = ?,
         updated_by = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      snapshot.name,
      snapshot.type,
      snapshot.application_deadline,
      snapshot.abstract_deadline,
      snapshot.manuscript_deadline,
      snapshot.start_date,
      snapshot.end_date,
    snapshot.website || '',
    snapshot.tag || '',
    areas,
    snapshot.location || '',
    snapshot.is_hidden ? 1 : 0,
    userId,
    snapshot.id
    );
    syncTagAreas(snapshot.tag, areas, snapshot.id, userId);
  } else {
    // Never re-create a row: a missing conference was permanently deleted.
    const err = new Error('学会が見つかりません');
    err.status = 404;
    throw err;
  }

  return toPublic(getRaw(snapshot.id));
}

// Permanently delete a conference and return the deleted public data, or null if not found.
// The delete and its audit entry commit together, so no delete goes unlogged.
function deleteById(id, userId) {
  const db = getDb();
  const existing = getRaw(id);
  if (!existing) return null;
  db.transaction(() => {
    db.prepare('DELETE FROM conferences WHERE id = ?').run(id);
    audit.logOperation({
      conferenceId: id,
      userId,
      action: 'delete',
      beforeData: existing,
      afterData: null,
    });
  })();
  return toPublic(existing);
}

/** Whether a row appears in the public list: neither hidden nor ended (dates compared in UTC). */
function isShownInPublicList(row) {
  const today = new Date().toISOString().slice(0, 10);
  return !row.is_hidden && !(row.end_date && row.end_date.slice(0, 10) < today);
}

/**
 * Tags whose records are all hidden or ended, meaning the next instance of the
 * conference series is not registered yet. `latest` is the most recent raw row.
 * @returns {{ tag: string, latest: object }[]}
 */
function listMissingTags() {
  const rows = getDb().prepare(`SELECT * FROM conferences WHERE tag <> '' ORDER BY tag`).all();
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.tag)) groups.set(row.tag, []);
    groups.get(row.tag).push(row);
  }
  const dateOf = (row) => (row.start_date || row.end_date || '').slice(0, 10);
  const missing = [];
  for (const [tag, items] of groups) {
    if (items.some(isShownInPublicList)) continue;
    const latest = items.reduce((a, b) => (dateOf(b) >= dateOf(a) ? b : a));
    missing.push({ tag, latest });
  }
  return missing;
}

/**
 * Permanently delete all records of a tag, each logged like a single delete.
 * Refuses the whole operation if any record is still shown in the public list
 * (not hidden and not ended), so a record added since the caller looked is safe.
 */
function deleteHiddenByTag(tag, userId) {
  if (!tag) {
    const err = new Error('タグを指定してください');
    err.status = 400;
    throw err;
  }
  const db = getDb();
  return db.transaction(() => {
    const rows = db.prepare('SELECT * FROM conferences WHERE tag = ?').all(tag);
    if (!rows.length) {
      const err = new Error('このタグの学会が見つかりません');
      err.status = 404;
      throw err;
    }
    if (rows.some(isShownInPublicList)) {
      const err = new Error('表示中の学会が含まれるタグは一括削除できません');
      err.status = 409;
      throw err;
    }
    return rows.map((r) => deleteById(r.id, userId));
  })();
}

module.exports = {
  toPublic,
  getById,
  getRaw,
  list,
  create,
  update,
  setHidden,
  restoreFromSnapshot,
  deleteById,
  deleteHiddenByTag,
  listMissingTags,
  listTags,
  listAreas,
  planAreaChange,
  replaceAreas,
  normalizeAreas,
  UNSET_AREA,
  COLUMNS,
};
