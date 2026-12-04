// k6 workload suite for the CMS vs WordPress benchmark.
// Run only via the manual GitHub Actions workflow (.github/workflows/benchmarks.yml).
//
// Env:
//   TARGET      sartham | wordpress          (default sartham)
//   BASE_URL    default http://127.0.0.1:18080
//   MODEL       open | closed                (default open)
//   RATE        open-loop peak arrivals/s     (default 400)
//   VUS         closed-loop virtual users     (default 100)
//   DURATION    steady stage length           (default 60s)
//   SLUGS       comma list of post slugs      (default post-1..post-20)
//   TERMS       comma list of search terms    (default alpha,beta,gamma,delta)
// Identical request mix for both targets: 80% HTML, 15% list API, 5% search.
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const TARGET = (__ENV.TARGET || 'sartham').toLowerCase();
const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const MODEL = (__ENV.MODEL || 'open').toLowerCase();
const RATE = parseInt(__ENV.RATE || '400', 10);
const VUS = parseInt(__ENV.VUS || '100', 10);
const DURATION = __ENV.DURATION || '60s';
const SLUGS = (__ENV.SLUGS || Array.from({ length: 20 }, (_, i) => `post-${i + 1}`).join(',')).split(',');
const TERMS = (__ENV.TERMS || 'alpha,beta,gamma,delta').split(',');

const htmlTrend = new Trend('html_duration', true);
const apiTrend = new Trend('api_duration', true);
const searchTrend = new Trend('search_duration', true);
const errors = new Rate('bench_errors');

const openLoop = {
  executor: 'ramping-arrival-rate',
  startRate: Math.max(1, Math.floor(RATE / 10)),
  timeUnit: '1s',
  preAllocatedVUs: Math.max(50, Math.floor(RATE / 4)),
  maxVUs: Math.max(200, RATE * 2),
  stages: [
    { target: RATE, duration: '30s' },
    { target: RATE, duration: DURATION },
    { target: 0, duration: '10s' },
  ],
};
const closedLoop = {
  executor: 'ramping-vus',
  startVUs: 1,
  stages: [
    { target: VUS, duration: '30s' },
    { target: VUS, duration: DURATION },
    { target: 0, duration: '10s' },
  ],
  gracefulRampDown: '10s',
};

export const options = {
  scenarios: { [MODEL === 'closed' ? 'closed_loop' : 'open_loop']: MODEL === 'closed' ? closedLoop : openLoop },
  thresholds: { bench_errors: ['rate<0.05'] },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function record(res, trend, okCheck) {
  trend.add(res.timings.duration);
  const ok = check(res, { 'status 200': (r) => r.status === 200, ...(okCheck || {}) });
  errors.add(!ok);
}

function runHtml() {
  const path = Math.random() < 0.2 ? '/' : `/blog/${pick(SLUGS)}`;
  record(http.get(`${BASE_URL}${path}`, { tags: { kind: 'html' } }), htmlTrend);
}

function runList() {
  const url = TARGET === 'wordpress'
    ? `${BASE_URL}/wp-json/wp/v2/posts?per_page=10`
    : `${BASE_URL}/api/posts?limit=10`;
  record(http.get(url, { tags: { kind: 'api' } }), apiTrend);
}

function runSearch() {
  const term = encodeURIComponent(pick(TERMS));
  if (TARGET === 'wordpress') {
    // WordPress native full-text search route.
    record(http.get(`${BASE_URL}/?s=${term}`, { tags: { kind: 'search' } }), searchTrend);
    return;
  }
  const res = http.get(`${BASE_URL}/api/search?q=${term}&limit=10`, { tags: { kind: 'search' } });
  record(res, searchTrend, {
    'search has results array': (r) => {
      try {
        const body = r.json();
        return Array.isArray(body.docs) || Array.isArray(body.results);
      } catch (_) {
        return false;
      }
    },
  });
}

export default function () {
  const roll = Math.random();
  if (roll < 0.8) runHtml();
  else if (roll < 0.95) runList();
  else runSearch();
}
