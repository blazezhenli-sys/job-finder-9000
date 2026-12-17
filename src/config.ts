import process from 'node:process';

const bool = (value: string | undefined, fallback: boolean) => value === undefined ? fallback : value.toLowerCase() === 'true';
const num = (value: string | undefined, fallback: number) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const minimumPollIntervalMs = 60 * 60 * 1000;
const minimumPollIntervalSeconds = 60 * 60;

export interface MastodonEndpoint { url: string; accessToken: string }

function mastodonEndpoints(): MastodonEndpoint[] {
  const legacyToken = process.env.MASTODON_ACCESS_TOKEN ?? '';
  const tokenMap = (() => { try { return JSON.parse(process.env.MASTODON_TOKENS_JSON ?? '{}') as Record<string, string>; } catch { return {}; } })();
  const raw = process.env.MASTODON_ENDPOINTS?.trim();
  let values: Array<string | { url?: string; accessToken?: string }> = [];
  if (raw) {
    try { values = JSON.parse(raw) as Array<string | { url?: string; accessToken?: string }>; }
    catch { values = raw.split(',').map((url) => url.trim()); }
  } else if (process.env.MASTODON_INSTANCES) {
    values = process.env.MASTODON_INSTANCES.split(',').map((url) => url.trim());
  } else {
    values = ['mastodon.social', 'hachyderm.io', 'infosec.exchange'];
  }
  return values.map((value, index) => {
    const url = typeof value === 'string' ? value : value.url ?? '';
    const host = url.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    return { url, accessToken: typeof value === 'string' ? tokenMap[host] ?? (index === 0 ? legacyToken : '') : value.accessToken ?? tokenMap[host] ?? (index === 0 ? legacyToken : '') };
  }).filter((endpoint) => endpoint.url);
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: num(process.env.PORT, 3000),
  workerMetricsPort: Math.max(1, Math.floor(num(process.env.WORKER_METRICS_PORT, 9464))),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://hiring:hiring@localhost:5432/hiring',
  databasePoolMax: Math.max(1, Math.floor(num(process.env.DB_POOL_MAX, 10))),
  runMigrations: bool(process.env.RUN_MIGRATIONS, true),
  privateApiKey: process.env.PRIVATE_API_KEY ?? '',
  enablePosts: bool(process.env.ENABLE_POSTS, true),
  enableBluesky: bool(process.env.ENABLE_BLUESKY, true),
  jetstreamUrl: process.env.BLUESKY_JETSTREAM_URL ?? 'wss://jetstream1.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post',
  enableHackerNews: bool(process.env.ENABLE_HACKER_NEWS, true),
  hnPollIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.HN_POLL_INTERVAL_MS, minimumPollIntervalMs)),
  enableXPosts: bool(process.env.ENABLE_X_POSTS, true),
  xSearchQuery: process.env.X_SEARCH_QUERY ?? `("we're hiring" OR "we are hiring" OR "now hiring" OR "join our team" OR "hiring engineers" OR "looking for developers") -is:retweet lang:en`,
  xPostPollIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.X_POST_POLL_INTERVAL_MS, minimumPollIntervalMs)),
  xPostRequestTimeoutMs: Math.max(1_000, num(process.env.X_POST_REQUEST_TIMEOUT_MS, 60_000)),
  xPostRetentionDays: Math.max(1, Math.floor(num(process.env.X_POST_RETENTION_DAYS, 30))),
  enableMastodon: bool(process.env.ENABLE_MASTODON, false),
  mastodonEndpoints: mastodonEndpoints(),
  enableReddit: bool(process.env.ENABLE_REDDIT, false),
  redditClientId: process.env.REDDIT_CLIENT_ID ?? '',
  redditClientSecret: process.env.REDDIT_CLIENT_SECRET ?? '',
  redditUserAgent: process.env.REDDIT_USER_AGENT ?? 'hiring-signal-discovery/0.1 by personal-use',
  redditSubreddits: (process.env.REDDIT_SUBREDDITS ?? 'forhire,startups,Entrepreneur,remotejs').split(',').map((value) => value.trim().replace(/^r\//, '')).filter(Boolean),
  redditPollIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.REDDIT_POLL_INTERVAL_MS, minimumPollIntervalMs)),
  redlistenWebhookSecret: process.env.REDLISTEN_WEBHOOK_SECRET ?? '',
  enableListings: bool(process.env.ENABLE_LISTINGS, true),
  // Scheduler cadence is fixed; due checks and per-board intervals control eligibility.
  listingsPollIntervalMs: 60_000,
  listingsBoardEligibilityIntervalMs: process.env.LISTINGS_POLL_INTERVAL_MS === undefined ? null : Math.max(60_000, num(process.env.LISTINGS_POLL_INTERVAL_MS, 3_600_000)),
  listingsPollConcurrency: Math.min(32, Math.max(1, Math.floor(num(process.env.LISTINGS_POLL_CONCURRENCY, 10)))),
  enableEmailExtraction: bool(process.env.ENABLE_EMAIL_EXTRACTION, false),
  enableCompanyEnrichment: bool(process.env.ENABLE_COMPANY_ENRICHMENT, true),
  searxngBaseUrl: (process.env.SEARXNG_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, ''),
  companyEnrichmentIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.COMPANY_ENRICHMENT_INTERVAL_MS, minimumPollIntervalMs)),
  companyEnrichmentConcurrency: Math.min(32, Math.max(1, Math.floor(num(process.env.COMPANY_ENRICHMENT_CONCURRENCY, 1)))),
  enableCompanySocialActivity: bool(process.env.ENABLE_COMPANY_SOCIAL_ACTIVITY, true),
  companySocialPollIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.COMPANY_SOCIAL_POLL_INTERVAL_MS, 10_800_000)),
  companySocialConcurrency: Math.min(32, Math.max(1, Math.floor(num(process.env.COMPANY_SOCIAL_CONCURRENCY, 1)))),
  companySocialBackfillLimit: Math.max(1, Math.floor(num(process.env.COMPANY_SOCIAL_BACKFILL_LIMIT, 50))),
  companySocialRetentionDays: Math.max(1, Math.floor(num(process.env.COMPANY_SOCIAL_RETENTION_DAYS, 14))),
  rsshubBaseUrl: (process.env.RSSHUB_BASE_URL ?? 'http://rsshub:1200').replace(/\/$/, ''),
  companySocialRsshubSchedulerIntervalMs: 60_000,
  companySocialXQueueIntervalMs: 60_000,
  companySocialRsshubPollIntervalMs: Math.max(minimumPollIntervalMs, num(process.env.COMPANY_SOCIAL_RSSHUB_POLL_INTERVAL_MS, 10_800_000)),
  companySocialRsshubConcurrency: Math.min(32, Math.max(1, Math.floor(num(process.env.COMPANY_SOCIAL_RSSHUB_CONCURRENCY, 1)))),
  companySocialRsshubTimeoutMs: Math.max(1_000, num(process.env.COMPANY_SOCIAL_RSSHUB_TIMEOUT_MS, 60_000)),
  companySocialRsshubRateLimitCooldownMs: Math.max(3_600_000, num(process.env.COMPANY_SOCIAL_RSSHUB_RATE_LIMIT_COOLDOWN_MS, 3_600_000)),
  companySocialStaleTaskMs: Math.max(60_000, num(process.env.COMPANY_SOCIAL_STALE_TASK_MS, 900_000)),
  enableCompanySocialX: bool(process.env.ENABLE_COMPANY_SOCIAL_X, true),
  enableListingDiscovery: bool(process.env.ENABLE_LISTING_DISCOVERY, true),
  listingDiscoveryValidationConcurrency: Math.max(1, Math.floor(num(process.env.LISTING_DISCOVERY_VALIDATION_CONCURRENCY, 4))),
  remotiveBoardPollIntervalSeconds: Math.max(minimumPollIntervalSeconds, num(process.env.REMOTIVE_POLL_INTERVAL_SECONDS, 21_600)),
  adzunaAppId: process.env.ADZUNA_APP_ID ?? '',
  adzunaAppKey: process.env.ADZUNA_APP_KEY ?? '',
  adzunaCountries: (process.env.ADZUNA_COUNTRIES ?? 'us,gb,au,sg').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
  adzunaQuery: process.env.ADZUNA_QUERY ?? 'software engineer developer backend full stack',
  adzunaWhere: process.env.ADZUNA_WHERE ?? '',
  adzunaBoardPollIntervalSeconds: Math.max(minimumPollIntervalSeconds, num(process.env.ADZUNA_POLL_INTERVAL_SECONDS, minimumPollIntervalSeconds)),
  devMode: bool(process.env.DEV_MODE, false),
  notifyRecovered: bool(process.env.NOTIFY_RECOVERED, false),
  retentionDays: num(process.env.RETENTION_DAYS, 30),
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: num(process.env.SMTP_PORT, 587),
    secure: bool(process.env.SMTP_SECURE, false),
    user: process.env.SMTP_USER ?? '',
    password: process.env.SMTP_PASSWORD ?? '',
    from: process.env.SMTP_FROM ?? '',
    recipient: process.env.NOTIFICATION_EMAIL ?? ''
  }
};
