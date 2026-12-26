import { config } from '../config.js';

export type TinyfishSearchResult = { url?: unknown; title?: unknown };

const requestTimes: number[] = [];
let rateLimitQueue: Promise<void> = Promise.resolve();

export class TinyfishQuotaUnavailableError extends Error {
  constructor(readonly retryAt: Date) {
    super(`TinyFish quota unavailable until ${retryAt.toISOString()}`);
    this.name = 'TinyfishQuotaUnavailableError';
  }
}

async function acquireTinyfishQuota(): Promise<void> {
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const previous = rateLimitQueue;
  rateLimitQueue = previous.then(() => turn);
  await previous;
  const now = Date.now();
  while (requestTimes.length && now - requestTimes[0] >= 3_600_000) requestTimes.shift();
  const minuteRequests = requestTimes.filter((time) => now - time < 60_000);
  if (minuteRequests.length < 30 && requestTimes.length < 500) {
    requestTimes.push(now);
    release();
    return;
  }
  const resetTimes = [
    ...(minuteRequests.length >= 30 ? [minuteRequests[0] + 60_050] : []),
    ...(requestTimes.length >= 500 ? [requestTimes[0] + 3_600_050] : [])
  ];
  release();
  throw new TinyfishQuotaUnavailableError(new Date(Math.max(now + 100, ...resetTimes)));
}

export async function tinyfishSearch(query: string): Promise<{ results: TinyfishSearchResult[]; sourceUrl: string }> {
  if (!config.tinyfishApiKey) throw new Error('TINYFISH_API_KEY is not configured');
  const searchUrl = new URL('https://api.search.tinyfish.ai/');
  searchUrl.searchParams.set('query', query);
  await acquireTinyfishQuota();
  const response = await fetch(searchUrl, { headers: { 'X-API-Key': config.tinyfishApiKey, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`TinyFish Search returned HTTP ${response.status}`);
  const payload = await response.json() as { results?: TinyfishSearchResult[] };
  if (!Array.isArray(payload.results)) throw new Error('TinyFish Search response did not contain a results array');
  return { results: payload.results, sourceUrl: searchUrl.href };
}
