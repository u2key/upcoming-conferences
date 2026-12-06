'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const rootDir = path.join(__dirname, '..');

/** A comma-separated list of model names; an empty setting means no fallback. */
/** A positive count from the environment, or no limit (Infinity) when unset or 0. */
function limit(value) {
  const n = parseInt(value || '0', 10);
  return n > 0 ? n : Infinity;
}

function modelList(value, fallback) {
  return (value === undefined ? fallback : value)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}

module.exports = {
  port: parseInt(process.env.PORT || '33330', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  sessionSecret: process.env.SESSION_SECRET || 'dev-only-session-secret-change-me',
  dbPath: process.env.DB_PATH || path.join(rootDir, 'data', 'conferences.db'),
  admin: {
    username: process.env.ADMIN_USERNAME || 'root',
    password: process.env.ADMIN_PASSWORD || 'toor',
    email: process.env.ADMIN_EMAIL || 'admin@localhost',
  },
  mail: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'noreply@upcoming-conferences.local',
  },
  appBaseUrl: process.env.APP_BASE_URL || 'https://confs.ourslab.jp',
  /** Whether to issue cross-site cookies (SameSite=None; Secure). Use in environments that require cookies in iframes. */
  crossSiteCookies: process.env.CROSS_SITE_COOKIES === 'true',
  /** Whether to append Partitioned attribute to cookies (CHIPS). Not universally supported; enable if desired. */
  cookiePartitioned: process.env.COOKIE_PARTITIONED === 'true',
  /** Monthly notification mail: sent on the first Monday from this hour, in this time zone. */
  notification: {
    timeZone: process.env.NOTIFICATION_TIMEZONE || 'Asia/Tokyo',
    hour: parseInt(process.env.NOTIFICATION_HOUR || '9', 10),
  },
  /** Reading conference information from text with an AI model. Off without an API key. */
  llm: {
    // gemini | anthropic; empty picks whichever key is set, Gemini first
    provider: process.env.LLM_PROVIDER || '',
    // Pro models aren't on the Gemini free tier. Hydrogen is, and read test CFPs correctly
    geminiModel: process.env.GEMINI_MODEL || 'gemini-4-hydrogen',
    // The daily check: a Flash-Lite model has a far larger free quota (about 500 calls a day)
    geminiWatchModel: process.env.GEMINI_WATCH_MODEL || 'gemini-3.5-flash-lite',
    // Tried in order when a model is out of quota, busy or not served (each free-tier quota is per model)
    geminiFallbackModels: modelList(process.env.GEMINI_FALLBACK_MODELS, 'gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash,gemini-3-flash-preview,gemini-3.5-flash-lite'),
    geminiWatchFallbackModels: modelList(process.env.GEMINI_WATCH_FALLBACK_MODELS, 'gemini-3.1-flash-lite'),
    // v1beta serves preview models as well as every v1 model
    geminiApiVersion: process.env.GEMINI_API_VERSION || 'v1beta',
    claudeModel: process.env.CLAUDE_MODEL || process.env.LLM_MODEL || 'claude-opus-5-5',
    effort: process.env.LLM_EFFORT || 'medium',
    // AI requests one person may start in an hour (text reading and tagging together)
    readsPerHour: parseInt(process.env.LLM_READS_PER_HOUR || '30', 10),
  },
  /** Daily check of conference websites for next editions and changes. */
  watch: {
    enabled: process.env.WATCH_ENABLED !== 'false',
    // next-edition URLs: once a day from this hour
    hour: parseInt(process.env.WATCH_HOUR || '4', 10),
    // conference pages (and the CFP pages they link to): every this many hours
    intervalHours: Math.min(24, Math.max(1, parseInt(process.env.WATCH_INTERVAL_HOURS || '6', 10))),
    // Every run reads every page and searches for every series. These can bring limits back:
    // pages read in a run (0: all)
    maxPages: limit(process.env.WATCH_MAX_PAGES),
    delayMs: parseInt(process.env.WATCH_DELAY_MS || '2000', 10),
    // AI calls in a run (0: no limit), and the wait between them, which keeps under 15 a minute
    maxAiCalls: limit(process.env.WATCH_MAX_AI_CALLS),
    aiDelayMs: parseInt(process.env.WATCH_AI_DELAY_MS || '5000', 10),
    // series searched on the web in a run (0: all), and days before a series is searched again (0: every run)
    maxSearches: limit(process.env.WATCH_MAX_SEARCHES),
    searchAgainDays: Math.max(0, parseInt(process.env.WATCH_SEARCH_AGAIN_DAYS || '0', 10) || 0),
    // true: ask the AI only about pages that changed since they were last read
    skipUnchanged: process.env.WATCH_SKIP_UNCHANGED === 'true',
  },
  /** Operation logs older than this many days are purged. */
  logRetentionDays: 90,
};
