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
const webSearch = require('./webSearch');
const { fetchText, htmlToText, extractLinks, isAllowedByRobots } = require('./safeFetch');

const MAX_PAGE_CHARS = 60000;
let running = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const yearOf = (conf) => suggestions.editionYear(conf);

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
  return { status: res.status, url: res.url, html: res.text, text: htmlToText(res.text).slice(0, MAX_PAGE_CHARS) };
}

const CFP_LINKS_TO_FOLLOW = 2;
const STRONG_CFP = /call\s*for\s*(papers|paper|contributions|submissions)|\bcfp\b|important\s*dates|deadlines?|論文募集|発表募集|講演募集|重要(な)?日程|重要な日付|締切|締め切り/i;
const WEAK_CFP = /submission|submit|authors?|papers?|募集|投稿|日程/i;
const NOT_A_PAGE = /\.(pdf|docx?|pptx?|xlsx?|zip|ics|png|jpe?g|gif|svg)(\?|$)/i;

/** The site a page belongs to, for staying on it: "www.conf.org" and "conf.org" are the same. */
const siteOf = (url) => new URL(url).hostname.replace(/^www\./, '');
const sameSite = (a, b) => {
  const x = siteOf(a);
  const y = siteOf(b);
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
};

/**
 * Links from a conference's page to its call for papers or important dates,
 * best first: on the same site, not the page itself, not files.
 */
function cfpLinks(html, pageUrl) {
  const seen = new Set([pageUrl]);
  const scored = [];
  for (const { url, text } of extractLinks(html, pageUrl)) {
    if (seen.has(url) || NOT_A_PAGE.test(url) || !sameSite(url, pageUrl)) continue;
    seen.add(url);
    const path = decodeURIComponent(new URL(url).pathname);
    const score =
      (STRONG_CFP.test(text) ? 6 : WEAK_CFP.test(text) ? 2 : 0) + (STRONG_CFP.test(path) ? 3 : WEAK_CFP.test(path) ? 1 : 0);
    if (score > 0) scored.push({ url, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.url);
}

/**
 * A conference's page together with the CFP pages it links to, as one text
 * with each page headed by its URL. Deadlines often sit on a separate page.
 */
async function readSite(url, { robotsCache, pause }) {
  const main = await readPage(url, robotsCache);
  if (!main.text) return main;
  const pages = [{ url: main.url, text: main.text }];
  for (const link of cfpLinks(main.html, main.url).slice(0, CFP_LINKS_TO_FOLLOW)) {
    await pause();
    try {
      const sub = await readPage(link, robotsCache);
      if (sub.text) pages.push({ url: sub.url, text: sub.text });
    } catch {
      // a linked page that can't be read just isn't included
    }
  }
  const perPage = Math.floor(MAX_PAGE_CHARS / pages.length);
  return {
    status: main.status,
    urls: pages.map((p) => p.url),
    text: pages.map((p) => `=== ${p.url} ===\n${p.text.slice(0, perPage)}`).join('\n\n'),
  };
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
    if (!candidate) {
      // No year in the address: the site may be rewritten in place for the next edition
      if (isHttp(conf.website) && year) {
        try {
          await checkRewrittenSite({ conf, latestId: latest.id, tag, year, robotsCache, report, pause });
        } catch (err) {
          report.errors.push(`${conf.website}: ${err.message}`);
        }
      }
      continue;
    }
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

    if (await suggestNextEdition({ conf, tag, year: year + 1, url: candidate, text: page.text, evidence: `${candidate} が見つかりました`, report })) {
      report.suggested += 1;
    }
  }
}

/**
 * Suggest a found next edition, with the dates the AI reads from its page
 * when the budget allows. True when a new suggestion was stored.
 */
async function suggestNextEdition({ conf, tag, year, url, text, evidence, name = null, report }) {
  const last = yearOf(conf);
  const fields = {
    name: name || (last && conf.name.includes(String(last)) ? conf.name.split(String(last)).join(String(year)) : `${conf.name}（${year}年）`),
    type: conf.type,
    tag,
    website: url,
    location: null,
  };
  if (llm.isEnabled() && !report.llmStopped && (await useAiCall(report))) {
    try {
      const proposals = await llm.extractConferences({
        document: text,
        known: suggestions.knownConferences().filter((c) => c.tag === tag),
        purpose: 'watch',
      });
      // Only what was read about this edition: a page often still shows the last one's dates
      const first = proposals.find((p) => {
        const read = suggestions.sanitize(p).fields;
        // its dates, or else the year in its name, must be this edition's; nothing stated contradicts nothing
        const stated = suggestions.editionYear({ startDate: read.startDate, endDate: read.endDate, name: read.name });
        return stated == null || stated === year;
      });
      if (!first && proposals.length) evidence = `${evidence}。${year}年の日程は読み取れませんでした`.slice(0, 300);
      if (first) {
        const read = suggestions.sanitize(first).fields;
        // A name without the year (as a site's title often is) would not tell the editions apart
        const named = read.name && read.name.includes(String(year)) ? read.name : fields.name;
        Object.assign(fields, read, { name: named, tag, website: url, type: read.type || conf.type });
        if (first.evidence) evidence = `${evidence}。${first.evidence}`.slice(0, 300);
      }
    } catch (err) {
      report.errors.push(`${url}: ${err.message}`);
      if (err.rateLimited) report.llmStopped = true; // the URL is still suggested, without dates
    }
  }
  for (const key of Object.keys(fields)) if (fields[key] == null) delete fields[key];
  delete fields.areas; // the tag's areas apply
  return !!suggestions.suggestFromProposal(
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
    { kind: 'next_url', source: url }
  );
}

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a page presents the given edition: the series' tag or an acronym of
 * its name right next to the year ("RAW 2027", "RAW'27", "RAW2027"), as the
 * heading of a rewritten site does. Stricter than namesEdition, since a past
 * edition's page can mention the next year in passing.
 */
function presentsEdition(text, conf, tag, year) {
  const names = [tag, ...(withoutYears(conf.name).match(/\b[A-Z][A-Za-z]*[A-Z][A-Za-z-]*\b/g) || []), withoutYears(conf.name)]
    .map((n) => String(n || '').trim())
    .filter((n) => n.length >= 3);
  const yy = String(year).slice(2);
  return names.some((n) =>
    new RegExp(`${escapeRegExp(n).replace(/\s+/g, '\\s+')}\\s*(?:${year}|['’]${yy})(?!\\d)`, 'i').test(text) ||
    new RegExp(`(?<!\\d)${year}\\s*(?:年度?)?\\s*${escapeRegExp(n).replace(/\s+/g, '\\s+')}`, 'i').test(text)
  );
}

/**
 * For a series whose address holds no year: read the last edition's site
 * again, and when it now presents the next edition (or the one after, for a
 * series held every other year), suggest that edition at the same address.
 * The AI is asked only when the site changed since it was last looked at.
 */
async function checkRewrittenSite({ conf, latestId, tag, year, robotsCache, report, pause }) {
  const db = getDb();
  report.reread += 1;
  const page = await readSite(conf.website, { robotsCache, pause });
  await pause();
  if (!page.text) return;
  const hash = crypto.createHash('sha256').update(page.text).digest('hex');
  const last = db.prepare('SELECT url, content_hash FROM page_checks WHERE conference_id = ?').get(latestId);
  if (config.watch.skipUnchanged && last && last.url === conf.website && last.content_hash === hash) return; // nothing new since last time
  const remember = () =>
    db.prepare(
      `INSERT INTO page_checks (conference_id, url, content_hash, checked_at) VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(conference_id) DO UPDATE SET url = excluded.url, content_hash = excluded.content_hash, checked_at = excluded.checked_at`
    ).run(latestId, conf.website, hash);
  const nextYear = [year + 1, year + 2].find((y) => presentsEdition(page.text, conf, tag, y));
  if (!nextYear) return remember(); // still the last edition's page
  const url = page.urls[0];
  const before = report.llmStopped;
  if (await suggestNextEdition({ conf, tag, year: nextYear, url, text: page.text, evidence: `${url} の内容が ${nextYear} 年版に変わりました`, report })) {
    report.suggested += 1;
  }
  // Remember the page once it was read for the new edition, so a quota failure is retried next day
  if (!report.llmStopped || before) remember();
}

const squash = (text) => String(text || '').toLowerCase().replace(/[\s\u3000]+/g, ' ');
const withoutYears = (name) => String(name || '').replace(/(?<!\d)(19|20)\d{2}(?!\d)|'\d{2}\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Whether a page belongs to this series: it names the series (its tag, its
 * name without the year, or an acronym in the name) and the given year.
 */
function namesEdition(text, conf, tag, year) {
  const page = squash(text);
  if (!page.includes(String(year))) return false;
  const names = [tag, withoutYears(conf.name), ...(withoutYears(conf.name).match(/\b[A-Z][A-Za-z]*[A-Z][A-Za-z-]*\b/g) || [])];
  return names.some((n) => squash(n).trim().length >= 3 && page.includes(squash(n).trim()));
}

/**
 * Ask the AI to search the web for the next edition of each series still
 * missing one, for when its URL changed beyond moving the year. Every series
 * is searched every run unless WATCH_SEARCH_AGAIN_DAYS sets a wait or
 * WATCH_MAX_SEARCHES a limit, and an answer becomes a suggestion
 * only once its page, opened here, names the series and the new year.
 */
async function searchNextEditions({ robotsCache, report, pause, manual = false }) {
  if (!llm.canSearch()) return;
  const db = getDb();
  const all = conferences.list({ includeHidden: true });
  const knownSites = new Set(all.map((c) => c.website).filter(Boolean));
  // Every series every run, unless WATCH_SEARCH_AGAIN_DAYS asks for a wait; an admin's manual run never waits
  const againDays = config.watch.searchAgainDays;
  const recentlyAsked = new Set(
    manual || !againDays
      ? []
      : db.prepare(`SELECT key FROM tagging_asked WHERE key LIKE 'search:%' AND asked_at >= datetime('now', ?)`).all(`-${againDays} days`).map((r) => r.key)
  );
  // Never searched first, then the longest ago, so repeated runs (manual ones too) work through every series
  const lastAsked = new Map(
    db.prepare(`SELECT key, asked_at FROM tagging_asked WHERE key LIKE 'search:%'`).all().map((r) => [r.key.slice('search:'.length), r.asked_at])
  );
  const missing = conferences
    .listMissingTags()
    .filter(({ tag, latest }) => !recentlyAsked.has(`search:${tag}`) && yearOf(conferences.toPublic(latest)))
    .sort((a, b) => (lastAsked.get(a.tag) || '').localeCompare(lastAsked.get(b.tag) || ''))
    .slice(0, config.watch.maxSearches);

  for (const { tag, latest } of missing) {
    if (report.llmStopped) break;
    const conf = conferences.toPublic(latest);
    const year = yearOf(conf);
    if (!year) continue;
    if (!(await useAiCall(report))) break;
    report.searched += 1;
    let found;
    try {
      found = await llm.findNextEdition({ name: conf.name, tag, year, website: conf.website || null, location: conf.location || null });
    } catch (err) {
      report.errors.push(`${tag} の検索: ${err.message}`);
      if (err.rateLimited) {
        if (!err.searchOnly) report.llmStopped = true;
        break; // no more searches this run; reading and tagging go on when only searching ran out
      }
      continue;
    }
    db.prepare(`INSERT INTO tagging_asked (key) VALUES (?) ON CONFLICT(key) DO UPDATE SET asked_at = datetime('now')`).run(`search:${tag}`);
    if (!found.found || !isHttp(found.website) || webSearch.isListingSite(found.website)) continue;
    const nextYear = found.year && found.year > year && found.year <= year + 2 ? found.year : year + 1;
    if (knownSites.has(found.website) || found.website === conf.website) continue;
    if (db.prepare('SELECT 1 FROM suggestions WHERE source = ?').get(found.website)) continue;

    let page;
    try {
      page = await readSite(found.website, { robotsCache, pause });
    } catch (err) {
      report.errors.push(`${found.website}: ${err.message}`);
      await pause();
      continue;
    }
    await pause();
    const url = page.urls ? page.urls[0] : null; // where it landed after redirects
    // The AI's answer is a lead only: the page itself must be this series' edition of that year
    if (!page.text || !url || knownSites.has(url) || !namesEdition(page.text, conf, tag, nextYear)) {
      report.unconfirmed += 1;
      continue;
    }
    const how = webSearch.provider() === 'tavily' ? 'Web検索（Tavily）' : 'Google検索';
    const evidence = `${how}で ${url} が見つかりました${found.evidence ? `（${found.evidence}）` : ''}`;
    if (await suggestNextEdition({ conf, tag, year: nextYear, url, text: page.text, evidence, name: found.name, report })) {
      report.suggested += 1;
      report.found += 1;
    }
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
      page = await readSite(conf.website, { robotsCache, pause });
    } catch (err) {
      report.errors.push(`${conf.website}: ${err.message}`);
      await pause();
      continue;
    }
    await pause();
    if (!page.text) continue;
    report.pagesFollowed += page.urls.length - 1;

    const hash = crypto.createHash('sha256').update(page.text).digest('hex');
    const last = db.prepare('SELECT url, content_hash FROM page_checks WHERE conference_id = ?').get(conf.id);
    if (config.watch.skipUnchanged && last && last.url === conf.website && last.content_hash === hash) continue; // unchanged: no need to ask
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

/** Propose areas and tags for what lacks them, in one AI call. */
async function suggestTags(report, manual = false) {
  if (!llm.isEnabled() || report.llmStopped) return;
  if (!(await useAiCall(report))) return;
  try {
    const result = await suggestions.suggestTagging({ purpose: 'watch', fromWatcher: !manual });
    if (result.nothingToAsk) report.aiCalls -= 1; // no call was made
    report.suggested += result.created.length;
    report.tagged = result.created.length;
  } catch (err) {
    report.errors.push(`タグ付け: ${err.message}`);
    if (err.rateLimited) report.llmStopped = true;
  }
}

/** Propose merging or removing areas, in one AI call, when the areas changed since it was last asked. */
async function suggestAreaChanges(report, manual = false) {
  if (!llm.isEnabled() || report.llmStopped) return;
  if (!(await useAiCall(report))) return;
  try {
    const result = await suggestions.suggestAreaChanges({ purpose: 'watch', fromWatcher: !manual });
    if (result.nothingToAsk) report.aiCalls -= 1; // no call was made
    report.suggested += result.created.length;
    report.areaChanges = result.created.length;
  } catch (err) {
    report.errors.push(`分野の統廃合: ${err.message}`);
    if (err.rateLimited) report.llmStopped = true;
  }
}

/** One full pass. Concurrent calls return null instead of running twice. */
async function runAll({ probe = true, pages = true, manual = false } = {}) {
  if (running) return null;
  running = true;
  suggestions.changed('watch-started');
  const report = {
    probed: 0,
    reread: 0,
    searched: 0,
    found: 0,
    unconfirmed: 0,
    checked: 0,
    pagesFollowed: 0,
    read: 0,
    suggested: 0,
    aiCalls: 0,
    deferred: 0,
    llmStopped: false,
    errors: [],
  };
  const robotsCache = new Map();
  const pause = () => sleep(config.watch.delayMs);
  try {
    if (probe) await probeNextEditions({ robotsCache, report, pause });
    if (pages) await checkPages({ robotsCache, report, pause });
    // Once a day, after the pages, so they get the AI budget first
    if (probe) await searchNextEditions({ robotsCache, report, pause, manual });
    if (probe) await suggestTags(report, manual);
    if (probe) await suggestAreaChanges(report, manual);
  } finally {
    running = false;
    suggestions.changed('watch-finished');
  }
  return report;
}

const isRunning = () => running;

function localDayAndHour(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')), minute: Number(get('minute')) };
}

/**
 * Run what is due: the conference pages once in every WATCH_INTERVAL_HOURS
 * slot of the day, and the next-edition URLs once a day from WATCH_HOUR.
 * Each run is claimed in watch_runs first, so restarts and extra instances
 * don't repeat it.
 */
async function runIfDue(now = new Date()) {
  if (running) return null;
  const { day, hour } = localDayAndHour(now);
  const db = getDb();
  const claim = (key) => db.prepare(`INSERT OR IGNORE INTO watch_runs (day) VALUES (?)`).run(key).changes > 0;
  const slot = Math.floor(hour / config.watch.intervalHours) * config.watch.intervalHours;
  const pagesKey = `pages ${day} ${String(slot).padStart(2, '0')}:00`;
  const probeKey = `probe ${day}`;
  const pages = claim(pagesKey);
  const probe = hour >= config.watch.hour && claim(probeKey);
  if (!pages && !probe) return null;
  const report = await runAll({ probe, pages });
  const summary = JSON.stringify(report);
  for (const [key, ran] of [[pagesKey, pages], [probeKey, probe]]) {
    if (ran) db.prepare(`UPDATE watch_runs SET finished_at = datetime('now'), summary = ? WHERE day = ?`).run(summary, key);
  }
  return report;
}

/**
 * Run now, at an admin's request: 'pages', 'daily' (next editions, tagging
 * and merging areas) or both. Unlike the schedule it searches and tags again at once.
 * Recorded in watch_runs as 'pages manual <local time>' / 'probe manual ...',
 * which leaves the scheduled runs' keys alone. Null when a run is going on.
 */
async function runNow(what = null, now = new Date()) {
  if (running) return null;
  const pages = what !== 'daily';
  const probe = what !== 'pages';
  const { day, hour, minute } = localDayAndHour(now);
  const stamp = `${day} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const keys = [pages && `pages manual ${stamp}`, probe && `probe manual ${stamp}`].filter(Boolean);
  const db = getDb();
  for (const key of keys) db.prepare(`INSERT OR REPLACE INTO watch_runs (day) VALUES (?)`).run(key);
  const report = await runAll({ probe, pages, manual: true });
  if (!report) return null;
  for (const key of keys) {
    db.prepare(`UPDATE watch_runs SET finished_at = datetime('now'), summary = ? WHERE day = ?`).run(JSON.stringify(report), key);
  }
  return report;
}

/** The latest run of a kind ('pages' or 'probe'), scheduled or manual, for showing when it last ran. */
function latestRun(kind) {
  const row = getDb()
    .prepare(`SELECT * FROM watch_runs WHERE day LIKE ? ORDER BY started_at DESC, rowid DESC LIMIT 1`)
    .get(`${kind} %`);
  if (!row) return null;
  const manual = row.day.startsWith(`${kind} manual `);
  return {
    day: row.day.replace(new RegExp(`^${kind} (manual )?`), ''),
    manual,
    finishedAt: row.finished_at,
    summary: row.summary ? JSON.parse(row.summary) : null,
  };
}

/** The latest page check, for showing when the sites were last looked at. */
const lastRun = () => latestRun('pages');
/** The latest daily check (next editions, tagging and merging areas). */
const lastDailyRun = () => latestRun('probe');

function startWatcher() {
  if (!config.watch.enabled) return;
  const check = () => runIfDue().catch((err) => console.error('[watcher] run failed:', err.message));
  check();
  setInterval(check, 30 * 60 * 1000).unref();
}

module.exports = { nextEditionUrl, cfpLinks, namesEdition, presentsEdition, runAll, runNow, runIfDue, isRunning, lastRun, lastDailyRun, startWatcher };
