'use strict';

/**
 * Web search through Tavily's API (https://docs.tavily.com), for finding a
 * conference's next edition when its address changed completely. Results are
 * only leads: the caller opens each page with safeFetch before trusting it.
 *
 * The request goes to one fixed API host with our key, like the Gemini calls,
 * not to an address taken from content, so it uses fetch directly.
 */

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TIMEOUT_MS = 30000;

// Listing, ranking and social sites: never the conference's own site
const EXCLUDED_DOMAINS = [
  'wikicfp.com',
  'conferenceradar.gitlab.io',
  'conferencealerts.com',
  'allconferencealert.com',
  'internationalconferencealerts.com',
  'waset.org',
  'call4paper.com',
  'ccfddl.com',
  'aideadlin.es',
  'sec-deadlines.github.io',
  'confsearch.org',
  'resurchify.com',
  'conferenceindex.org',
  'conference-service.com',
  'easychair.org',
  'researchgate.net',
  'linkedin.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'youtube.com',
];

let testFetch = null;
/** Replace the HTTP call in tests: fn(url, init) -> Response-like. */
function setFetchForTests(fn) {
  testFetch = fn;
}

const apiKey = () => process.env.TAVILY_API_KEY || '';

/**
 * Which search the next-edition search uses: 'tavily', 'gemini' (Google
 * Search grounding) or 'none'. WEB_SEARCH_PROVIDER decides; empty picks
 * Tavily when its key is set, else Gemini.
 */
function provider() {
  const chosen = (process.env.WEB_SEARCH_PROVIDER || '').trim().toLowerCase();
  if (chosen === 'tavily' || chosen === 'gemini' || chosen === 'none') return chosen;
  return apiKey() ? 'tavily' : 'gemini';
}

function failure(message, status, extra = {}) {
  return Object.assign(new Error(message), { status }, extra);
}

/**
 * Search the web.
 * @returns {Promise<{ url: string, title: string, content: string }[]>}
 */
async function search(query, { maxResults = 8 } = {}) {
  if (!apiKey()) throw failure('Tavily のAPIキー（TAVILY_API_KEY）が設定されていません', 503);
  const doFetch = testFetch || fetch;
  let res;
  try {
    res = await doFetch(TAVILY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey()}` },
      // basic: 1 credit a search (the free plan has 1,000 a month)
      body: JSON.stringify({ query, search_depth: 'basic', topic: 'general', max_results: maxResults, exclude_domains: EXCLUDED_DOMAINS }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw failure(`Tavily に接続できませんでした（${err.name === 'TimeoutError' ? 'TIMEOUT' : err.message}）`, 502);
  }
  const raw = await res.text();
  if (!res.ok) {
    let detail = raw;
    try {
      const body = JSON.parse(raw);
      detail = (body.detail && (body.detail.error || JSON.stringify(body.detail))) || raw;
    } catch {
      // not JSON
    }
    detail = String(detail).replace(/\s+/g, ' ').slice(0, 200);
    if (res.status === 401) throw failure('Tavily のAPIキーが無効です。TAVILY_API_KEY を確認してください', 503, { searchOnly: true, rateLimited: true });
    // 429: too many a minute; 432: the plan's monthly credits are used up; 433: pay-as-you-go limit
    if (res.status === 429 || res.status === 432 || res.status === 433) {
      const why = res.status === 429 ? '1分あたりの上限' : '今月の利用枠';
      throw failure(`Tavily の${why}に達しました（${detail}）`, 503, { searchOnly: true, rateLimited: true });
    }
    throw failure(`Tavily の検索に失敗しました（${res.status}: ${detail}）`, 502);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw failure('Tavily の応答を読み取れませんでした', 502);
  }
  return (Array.isArray(data.results) ? data.results : [])
    .filter((r) => r && typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
    .map((r) => ({ url: r.url, title: String(r.title || '').slice(0, 300), content: String(r.content || '').slice(0, 1500) }));
}

/** Whether a URL is on one of the listing sites, which are never a conference's own site. */
function isListingSite(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return EXCLUDED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

module.exports = { provider, search, setFetchForTests, isListingSite, EXCLUDED_DOMAINS };
