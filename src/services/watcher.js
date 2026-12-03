'use strict';

/**
 * Daily look at conference websites, turning what it finds into suggestions:
 *  - next_url: for a series whose editions have all ended, try last edition's
 *    URL with the year moved forward; a page that answers and names the new
 *    year suggests the next edition.
 *  - page_update: for a conference not held yet, read its page and suggest
 *    changed dates or venue. The model is only asked when the page changed.
 * Pages are fetched politely: robots.txt is honored and requests are spaced out.
 */

const crypto = require('crypto');
const { getDb } = require('../db/database');
const config = require('../config');
const conferences = require('./conferences');
const suggestions = require('./suggestions');
const llm = require('./llm');
const { fetchText, htmlToText, isAllowedByRobots } = require('./safeFetch');

const MAX_PAGE_CHARS = 60000;
let running = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const yearOf = (conf) => {
  const fromDate = /^(\d{4})/.exec(conf.startDate || conf.endDate || '');
  if (fromDate) return Number(fromDate[1]);
  const fromName = /(?<!\d)(20\d{2})(?!\d)/.exec(conf.name || '');
  return fromName ? Number(fromName[1]) : null;
};

/**
 * The URL of the next edition, or null when the URL holds no year to move.
 * "conf2025.org/2025/" -> "conf2026.org/2026/"; a two-digit year ("conf25")
 * is moved only when the four-digit form is absent.
 */
function nextEditionUrl(url, year) {
  if (!url || !year) return null;
  const from = String(year);
  const to = String(year + 1);
  const four = new RegExp(`(?<!\\d)${from}(?!\\d)`, 'g');
  if (four.test(url)) return url.replace(four, to);
  const two = new RegExp(`(?<=[A-Za-z_-])${from.slice(2)}(?!\\d)`, 'g');
  const matches = url.match(two);
  return matches && matches.length === 1 ? url.replace(two, to.slice(2)) : null;
}

async function readPage(url, robotsCache) {
  if (!(await isAllowedByRobots(url, { cache: robotsCache }))) return { skipped: 'robots' };
  const res = await fetchText(url);
  if (res.status < 200 || res.status >= 300) return { status: res.status };
  return { status: res.status, url: res.url, text: htmlToText(res.text).slice(0, MAX_PAGE_CHARS) };
}

const isHttp = (url) => /^https?:\/\//i.test(url || '');

/** Look for the next edition of each series whose editions have all ended or been hidden. */
async function probeNextEditions({ robotsCache, report, pause }) {
  const all = conferences.list({ includeHidden: true });
  const db = getDb();
  for (const { tag, latest } of conferences.listMissingTags()) {
    const conf = conferences.toPublic(latest);
    const year = yearOf(conf);
    const candidate = isHttp(conf.website) ? nextEditionUrl(conf.website, year) : null;
    if (!candidate) continue;
    if (all.some((c) => c.website === candidate)) continue;
    if (db.prepare('SELECT 1 FROM suggestions WHERE source = ?').get(candidate)) continue;

    report.probed += 1;
    let page;
    try {
      page = await readPage(candidate, robotsCache);
    } catch (err) {
      report.errors.push(`${candidate}: ${err.message}`);
      await pause();
      continue;
    }
    await pause();
    // A site that answers every path (or redirects home) proves nothing; the page must name the new year
    if (!page.text || !page.text.includes(String(year + 1))) continue;

    const fields = {
      name: conf.name.includes(String(year)) ? conf.name.split(String(year)).join(String(year + 1)) : `${conf.name}（${year + 1}年）`,
      type: conf.type,
      tag,
      website: candidate,
      location: null,
    };
    let evidence = `${candidate} が見つかりました`;
    if (llm.isEnabled() && !report.llmStopped && (await useAiCall(report))) {
      try {
        const [first] = await llm.extractConferences({
          document: page.text,
          known: suggestions.knownConferences().filter((c) => c.tag === tag),
          purpose: 'watch',
        });
        if (first) {
          const read = suggestions.sanitize(first).fields;
          Object.assign(fields, read, { tag, website: candidate, type: read.type || conf.type });
          if (first.evidence) evidence = first.evidence.slice(0, 300);
        }
      } catch (err) {
        report.errors.push(`${candidate}: ${err.message}`);
        if (err.rateLimited) report.llmStopped = true; // the URL is still suggested, without dates
      }
    }
    for (const key of Object.keys(fields)) if (fields[key] == null) delete fields[key];
    delete fields.areas; // the tag's areas apply
    const stored = suggestions.suggestFromProposal(
      {
        existing_id: null,
        name: fields.name,
        type: fields.type,
        application_deadline: fields.applicationDeadline ?? null,
        abstract_deadline: fields.abstractDeadline ?? null,
        manuscript_deadline: fields.manuscriptDeadline ?? null,
        start_date: fields.startDate ?? null,
        end_date: fields.endDate ?? null,
        location: fields.location ?? null,
        website: fields.website,
        tag: fields.tag,
        areas: [],
        evidence,
      },
      { kind: 'next_url', source: candidate }
    );
    if (stored) report.suggested += 1;
  }
}

/** Read the page of each conference not held yet, and suggest what changed. */
async function checkPages({ robotsCache, report, pause }) {
  if (!llm.isEnabled()) return;
  const today = new Date().toISOString().slice(0, 10);
  const db = getDb();
  // Pages read longest ago first, so a daily AI budget works through all of them over a few days
  const lastRead = new Map(db.prepare('SELECT conference_id, checked_at FROM page_checks').all().map((r) => [r.conference_id, r.checked_at]));
  const targets = conferences
    .list({ includeHidden: false })
    .filter((c) => isHttp(c.website) && !(c.endDate && c.endDate.slice(0, 10) < today))
    .sort((a, b) => (lastRead.get(a.id) || '').localeCompare(lastRead.get(b.id) || ''))
    .slice(0, config.watch.maxPages);
  for (const conf of targets) {
    // Out of quota: more calls only fail and use up what returns later; try again tomorrow
    if (report.llmStopped) break;
    report.checked += 1;
    let page;
    try {
      page = await readPage(conf.website, robotsCache);
    } catch (err) {
      report.errors.push(`${conf.website}: ${err.message}`);
      await pause();
      continue;
    }
    await pause();
    if (!page.text) continue;

    const hash = crypto.createHash('sha256').update(page.text).digest('hex');
    const last = db.prepare('SELECT url, content_hash FROM page_checks WHERE conference_id = ?').get(conf.id);
    if (last && last.url === conf.website && last.content_hash === hash) continue; // unchanged: no need to ask
    // Out of today's budget: leave it unrecorded, so it is read on a later day
    if (!(await useAiCall(report))) {
      report.deferred += 1;
      continue;
    }

    try {
      const target = {
        id: conf.id,
        name: conf.name,
        tag: conf.tag,
        applicationDeadline: conf.applicationDeadline,
        abstractDeadline: conf.abstractDeadline,
        manuscriptDeadline: conf.manuscriptDeadline,
        startDate: conf.startDate,
        endDate: conf.endDate,
        location: conf.location,
      };
      const proposals = await llm.extractConferences({ document: page.text, known: [], target, purpose: 'watch' });
      const proposal = proposals.find((p) => p.existing_id === conf.id) || proposals[0];
      report.read += 1;
      if (proposal && suggestions.suggestFromProposal(proposal, { kind: 'page_update', source: conf.website, targetId: conf.id })) {
        report.suggested += 1;
      }
      // Remember the page only once it was read, so a failed read is retried next time
      db.prepare(
        `INSERT INTO page_checks (conference_id, url, content_hash, checked_at) VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(conference_id) DO UPDATE SET url = excluded.url, content_hash = excluded.content_hash, checked_at = excluded.checked_at`
      ).run(conf.id, conf.website, hash);
    } catch (err) {
      report.errors.push(`${conf.website}: ${err.message}`);
      if (err.rateLimited) report.llmStopped = true;
    }
  }
}

/**
 * Take one AI call from this run's budget, waiting first so calls stay under
 * a per-minute limit. False when the budget is spent.
 */
async function useAiCall(report) {
  if (report.aiCalls >= config.watch.maxAiCalls) return false;
  if (report.aiCalls > 0) await sleep(config.watch.aiDelayMs);
  report.aiCalls += 1;
  return true;
}

/** One full pass. Concurrent calls return null instead of running twice. */
async function runAll() {
  if (running) return null;
  running = true;
  const report = { probed: 0, checked: 0, read: 0, suggested: 0, aiCalls: 0, deferred: 0, llmStopped: false, errors: [] };
  const robotsCache = new Map();
  const pause = () => sleep(config.watch.delayMs);
  try {
    await probeNextEditions({ robotsCache, report, pause });
    await checkPages({ robotsCache, report, pause });
  } finally {
    running = false;
  }
  return report;
}

const isRunning = () => running;

function localDayAndHour(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.notification.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/** Run once a day from the configured hour; the day is claimed first so restarts don't repeat it. */
async function runDailyIfDue(now = new Date()) {
  const { day, hour } = localDayAndHour(now);
  if (hour < config.watch.hour || running) return null;
  const db = getDb();
  if (!db.prepare(`INSERT OR IGNORE INTO watch_runs (day) VALUES (?)`).run(day).changes) return null;
  const report = await runAll();
  db.prepare(`UPDATE watch_runs SET finished_at = datetime('now'), summary = ? WHERE day = ?`).run(JSON.stringify(report), day);
  return report;
}

function lastRun() {
  const row = getDb().prepare('SELECT * FROM watch_runs ORDER BY day DESC LIMIT 1').get();
  return row ? { day: row.day, finishedAt: row.finished_at, summary: row.summary ? JSON.parse(row.summary) : null } : null;
}

function startWatcher() {
  if (!config.watch.enabled) return;
  const check = () => runDailyIfDue().catch((err) => console.error('[watcher] run failed:', err.message));
  check();
  setInterval(check, 30 * 60 * 1000).unref();
}

module.exports = { nextEditionUrl, runAll, runDailyIfDue, isRunning, lastRun, startWatcher };
