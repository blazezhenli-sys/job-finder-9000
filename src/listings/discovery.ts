import { request as httpsRequest } from 'node:https';
import { config } from '../config.js';
import { pool, withTransaction } from '../db.js';
import { events } from '../pipeline-service.js';
import type { AtsProvider } from '../types.js';
import { fetchAtsBoard } from './ats.js';
import { resolveAtsBoardIdentity } from './identity.js';
import { ensureEmployerForBoard } from './employer-resolution.js';

export type DiscoveryProvider = Extract<AtsProvider, 'greenhouse' | 'ashby' | 'lever' | 'workday' | 'workable' | 'jazzhr' | 'successfactors' | 'bamboohr' | 'zoho_recruit' | 'manatal'>;
type DiscoveryMode = 'full' | 'recent';
export type DiscoveryArchiveSource = 'internet_archive_then_common_crawl' | 'common_crawl_only';
type Candidate = { provider: DiscoveryProvider; identifier: string; boardUrl: string; sourceUrl: string; source: string; metadata?: Record<string, unknown> };

const providers: DiscoveryProvider[] = ['greenhouse', 'ashby', 'lever', 'workday', 'workable', 'jazzhr', 'successfactors', 'bamboohr', 'zoho_recruit', 'manatal'];
const domains: Record<DiscoveryProvider, string[]> = {
  greenhouse: ['boards.greenhouse.io', 'job-boards.greenhouse.io'],
  ashby: ['jobs.ashbyhq.com'],
  lever: ['jobs.lever.co'], workday: ['myworkdayjobs.com'], workable: ['apply.workable.com'], jazzhr: ['applytojob.com'], successfactors: ['successfactors.com'], bamboohr: ['bamboohr.com'], zoho_recruit: ['zohorecruit.com'], manatal: ['careers-page.com']
};
const junk = new Set(['_next', 'api', 'static', 'assets', 'meeting', 'b', 'favicon.ico', 'robots.txt', 'sitemap.xml', 'embed', 'css', 'js', 'images', 'img']);
const slugShape = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,60}$/;
const userAgent = 'hiring-signal-discovery-board-discovery/0.1 (public ATS discovery)';
let lastArchiveRequest = 0;
let requestGate = Promise.resolve();
let discoveryRunning = false;
let opportunityListener: ((data: unknown) => void) | undefined;
let discoveryRetryTimer: NodeJS.Timeout | undefined;

class DiscoveryCancelledError extends Error {
  constructor() { super('ATS discovery cancelled'); this.name = 'DiscoveryCancelledError'; }
}

function throwIfCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new DiscoveryCancelledError();
}

function cancellableDelay(ms: number, signal?: AbortSignal) {
  throwIfCancelled(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(new DiscoveryCancelledError()); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function publicBoardUrl(provider: DiscoveryProvider, identifier: string) {
  if (provider === 'greenhouse') return `https://boards.greenhouse.io/${encodeURIComponent(identifier)}`;
  if (provider === 'ashby') return `https://jobs.ashbyhq.com/${encodeURIComponent(identifier)}`;
  if (provider === 'lever') return `https://jobs.lever.co/${encodeURIComponent(identifier)}`;
  return `https://${identifier}`;
}

function plausible(identifier: string, provider: DiscoveryProvider) {
  const lower = identifier.toLowerCase();
  return slugShape.test(identifier) && !junk.has(lower) && !(provider === 'ashby' && lower.startsWith('root.')) && !/^[0-9a-f-]{30,}$/i.test(identifier);
}

export function extractAtsBoardFromUrl(value: string): Candidate | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host.endsWith('.myworkdayjobs.com')) {
    const siteIndex = url.pathname.split('/').filter(Boolean).indexOf('wday');
    const parts = url.pathname.split('/').filter(Boolean);
    if (siteIndex >= 0 && parts[siteIndex + 1] === 'cxs' && parts[siteIndex + 2] && parts[siteIndex + 3]) {
      const identifier = `${host}|${parts[siteIndex + 2]}|${parts[siteIndex + 3]}`;
      return { provider: 'workday', identifier, boardUrl: value, sourceUrl: value, source: 'url' };
    }
    const jobParts = url.pathname.split('/').filter(Boolean);
    const localeIndex = jobParts.findIndex((part) => /^en[-_]\w+$/i.test(part));
    const tenant = host.slice(0, -'.myworkdayjobs.com'.length).split('.')[0];
    const site = localeIndex >= 0 ? jobParts[localeIndex + 1] : undefined;
    if (tenant && site) {
      const identifier = `${host}|${tenant}|${site}`;
      const boardUrl = `${url.origin}/${jobParts[localeIndex]}/${site}`;
      return { provider: 'workday', identifier, boardUrl, sourceUrl: value, source: 'url' };
    }
  }
  if (host.endsWith('.bamboohr.com')) return { provider: 'bamboohr', identifier: host.split('.')[0], boardUrl: `https://${host}/careers`, sourceUrl: value, source: 'url' };
  if (host.endsWith('.applytojob.com')) return { provider: 'jazzhr', identifier: host, boardUrl: `https://${host}/apply`, sourceUrl: value, source: 'url' };
  if (host.endsWith('.zohorecruit.com') && url.pathname.toLowerCase().startsWith('/jobs/careers')) return { provider: 'zoho_recruit', identifier: host, boardUrl: `https://${host}/jobs/Careers`, sourceUrl: value, source: 'url' };
  if (host === 'apply.workable.com' && url.pathname.split('/').filter(Boolean).length >= 2) { const account = url.pathname.split('/').filter(Boolean)[0]; return { provider: 'workable', identifier: account, boardUrl: `https://apply.workable.com/${account}`, sourceUrl: value, source: 'url' }; }
  if (host === 'careers-page.com' && url.pathname.split('/').filter(Boolean)[0]) { const slug = url.pathname.split('/').filter(Boolean)[0]; return { provider: 'manatal', identifier: slug, boardUrl: `https://careers-page.com/${slug}`, sourceUrl: value, source: 'url' }; }
  const provider = (Object.entries(domains).find(([, hosts]) => hosts.some((domain) => host === domain || host.endsWith(`.${domain}`)))?.[0] ?? '') as DiscoveryProvider;
  if (!provider) return null;
  const identifier = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] ?? '').trim();
  if (!identifier || !plausible(identifier, provider)) return null;
  return { provider, identifier: provider === 'successfactors' ? url.origin : identifier, boardUrl: provider === 'successfactors' ? url.origin : publicBoardUrl(provider, identifier), sourceUrl: value, source: 'url' };
}

export function extractAtsBoardsFromText(text: string): Candidate[] {
  const seen = new Set<string>(); const found: Candidate[] = [];
  for (const match of text.match(/https?:\/\/[^\s<>'")]+/gi) ?? []) {
    const value = match.replace(/[),.;!?]+$/, ''); const candidate = extractAtsBoardFromUrl(value); if (!candidate) continue;
    const key = `${candidate.provider}:${candidate.identifier.toLowerCase()}`;
    if (!seen.has(key)) { seen.add(key); found.push(candidate); }
  }
  return found;
}

async function request(url: string, init: RequestInit = {}, retries = 3, timeoutMs = 60_000, cancelSignal?: AbortSignal): Promise<{ status: number; headers: Headers; body: string }> {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    throwIfCancelled(cancelSignal);
    await waitForRequestSlot();
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
      const response = await fetch(url, { ...init, headers: { 'User-Agent': userAgent, Accept: 'application/json,text/plain', ...(init.headers ?? {}) }, signal });
      const body = await response.text();
      throwIfCancelled(cancelSignal);
      if (response.status >= 500) {
        await response.body?.cancel();
        throw new Error(`Archive returned HTTP ${response.status}`);
      }
      if (response.status === 429 || response.status === 403) {
        if (attempt + 1 >= retries) return { status: response.status, headers: response.headers, body };
        const retryAfterHeader = response.headers.get('retry-after');
        const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
        await cancellableDelay(Math.min(30_000, Number.isFinite(retryAfter) ? retryAfter * 1000 : 2 ** attempt * 1000), cancelSignal);
        continue;
      }
      return { status: response.status, headers: response.headers, body };
    } catch (error) {
      throwIfCancelled(cancelSignal);
      if (attempt + 1 >= retries) throw error;
      await cancellableDelay(2 ** attempt * 1000, cancelSignal);
    }
  }
  throw new Error(`Request failed: ${url}`);
}

async function readErrorPreview(response: import('node:http').IncomingMessage, limit = 512) {
  let body = '';
  response.setEncoding('utf8');
  try {
    for await (const chunk of response) {
      if (body.length < limit) body += String(chunk).slice(0, limit - body.length);
    }
  } catch (error) {
    if (!body) body = `[error reading response body: ${error instanceof Error ? error.message : String(error)}]`;
  }
  return body;
}

async function streamRequest(url: string, onChunk: (chunk: string) => Promise<void>, onResponse?: (status: number) => void, retries = 4, timeoutMs = 90_000, cancelSignal?: AbortSignal) {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    throwIfCancelled(cancelSignal);
    console.warn(`[worker] ATS archive stream attempt ${attempt + 1}/${retries} starting`);
    console.warn(`[worker] ATS archive stream attempt ${attempt + 1}/${retries}: waiting for rate-limit slot`);
    await waitForRequestSlot();
    throwIfCancelled(cancelSignal);
    console.warn(`[worker] ATS archive stream attempt ${attempt + 1}/${retries}: rate-limit slot acquired; starting HTTPS request`);
    let request: ReturnType<typeof httpsRequest> | undefined;
    let receivedChunk = false;
    const attemptStartedAt = Date.now();
    let rejectTimeout!: (error: Error) => void;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let heartbeatHandle: NodeJS.Timeout | undefined;
    const abortRequest = () => request?.destroy(new DiscoveryCancelledError());
    cancelSignal?.addEventListener('abort', abortRequest, { once: true });
    if (cancelSignal?.aborted) { cancelSignal.removeEventListener('abort', abortRequest); throw new DiscoveryCancelledError(); }
    const timeoutPromise = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
    try {
      timeoutHandle = setTimeout(() => {
        const error = new Error(`Archive stream attempt ${attempt + 1}/${retries} timed out after ${timeoutMs}ms`);
        console.error(`[worker] ATS discovery archive HTTPS timeout (${Date.now() - attemptStartedAt}ms): ${url}`);
        request?.destroy(error);
        rejectTimeout(error);
      }, timeoutMs);
      heartbeatHandle = setInterval(() => console.warn(`[worker] ATS archive stream attempt ${attempt + 1}/${retries}: request still in flight after ${Math.round((Date.now() - attemptStartedAt) / 1000)}s`), 5_000);
      const retryDelayMs = await Promise.race([
        (async () => {
          const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
            request = httpsRequest(url, { headers: { 'User-Agent': userAgent, Accept: 'application/json' } }, resolve);
            request.on('socket', (socket) => {
              console.warn(`[worker] ATS archive attempt ${attempt + 1}/${retries}: socket assigned (${socket.remoteAddress ?? 'connecting'})`);
              socket.once('lookup', (error, address, family) => console.warn(`[worker] ATS archive attempt ${attempt + 1}/${retries}: DNS ${error ? `failed (${error.message})` : `resolved ${address} IPv${family}`}`));
              socket.once('connect', () => console.warn(`[worker] ATS archive attempt ${attempt + 1}/${retries}: TCP connected to ${socket.remoteAddress}:${socket.remotePort}`));
              (socket as import('node:tls').TLSSocket).once('secureConnect', () => console.warn(`[worker] ATS archive attempt ${attempt + 1}/${retries}: TLS connected; authorized=${(socket as import('node:tls').TLSSocket).authorized}`));
            });
            request.once('finish', () => console.warn(`[worker] ATS archive attempt ${attempt + 1}/${retries}: request sent; awaiting response headers`));
            request.once('error', reject);
            request.end();
          });
          const status = response.statusCode ?? 0;
          onResponse?.(status);
          if (status === 429 || status === 403 || status >= 500) {
            const backendHeaders = ['x-app-server', 'x-be', 'x-ts', 'retry-after']
              .map((name) => `${name}=${response.headers[name] ?? '-'}`).join(' ');
            const preview = await readErrorPreview(response);
            throwIfCancelled(cancelSignal);
            console.warn(`[worker] ATS archive error response HTTP ${status}; ${backendHeaders}; body=${JSON.stringify(preview)}`);
            if (attempt + 1 >= retries) throw new Error(`Archive returned HTTP ${status}`);
            const retryAfterHeader = response.headers['retry-after'];
            const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
            const delayMs = Math.min(30_000, Number.isFinite(retryAfter) ? retryAfter * 1000 : 5_000 * 2 ** attempt);
            console.warn(`[worker] ATS archive HTTP ${status}; retry ${attempt + 2}/${retries} in ${delayMs}ms`);
            return delayMs;
          }
          if (status < 200 || status >= 300) throw new Error(`Archive returned HTTP ${status}`);
          const decoder = new TextDecoder();
          for await (const chunk of response) {
            receivedChunk = true;
            await onChunk(decoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { stream: true }));
          }
          const remainder = decoder.decode();
          if (remainder) await onChunk(remainder);
          return null;
        })(),
        timeoutPromise
      ]);
      clearTimeout(timeoutHandle);
      clearInterval(heartbeatHandle);
      if (retryDelayMs !== null) {
        await cancellableDelay(retryDelayMs, cancelSignal);
        console.warn(`[worker] ATS archive retry delay elapsed; continuing to attempt ${attempt + 2}/${retries}`);
        continue;
      }
      return;
    } catch (error) {
      clearTimeout(timeoutHandle);
      clearInterval(heartbeatHandle);
      request?.destroy();
      cancelSignal?.removeEventListener('abort', abortRequest);
      throwIfCancelled(cancelSignal);
      if (receivedChunk || attempt + 1 >= retries) throw error;
      const delayMs = Math.min(30_000, 5_000 * 2 ** attempt);
      console.warn(`[worker] ATS archive request attempt ${attempt + 1}/${retries} failed (${error instanceof Error ? error.message : String(error)}); retrying in ${delayMs}ms`);
      await cancellableDelay(delayMs, cancelSignal);
    } finally {
      cancelSignal?.removeEventListener('abort', abortRequest);
    }
  }
  throw new Error(`Archive request failed: ${url}`);
}

async function waitForRequestSlot() {
  let release!: () => void;
  const previous = requestGate;
  requestGate = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  const wait = Math.max(0, 250 - (Date.now() - lastArchiveRequest));
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  lastArchiveRequest = Date.now();
  release();
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>) {
  let nextIndex = 0;
  const workerCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  }));
}

export async function consumeJsonArrayRows(chunk: string, state: { depth: number; inString: boolean; escaped: boolean; row?: string }, onRow: (row: unknown[]) => Promise<void>) {
  let segmentStart = 0;
  for (let index = 0; index < chunk.length; index += 1) {
    const character = chunk[index];
    if (!state.row) {
      if (character === '[') {
        state.depth += 1;
        if (state.depth === 2) {
          state.row = '[';
          segmentStart = index + 1;
        }
      }
      continue;
    }
    if (state.inString) {
      if (state.escaped) state.escaped = false;
      else if (character === '\\') state.escaped = true;
      else if (character === '"') state.inString = false;
      continue;
    }
    if (character === '"') state.inString = true;
    else if (character === '[' || character === '{') state.depth += 1;
    else if (character === ']' || character === '}') {
      state.depth -= 1;
      if (state.depth === 1) {
        state.row += chunk.slice(segmentStart, index + 1);
        const row = JSON.parse(state.row) as unknown;
        state.row = undefined;
        segmentStart = index + 1;
        await onRow(Array.isArray(row) ? row : []);
      }
    }
  }
  if (state.row) state.row += chunk.slice(segmentStart);
}

function addUrl(seen: Map<string, Candidate>, provider: DiscoveryProvider, url: string, source: string, metadata: Record<string, unknown> = {}) {
  const candidate = extractAtsBoardFromUrl(url); if (!candidate || candidate.provider !== provider) return;
  const key = `${provider}:${candidate.identifier.toLowerCase()}`;
  if (!seen.has(key)) seen.set(key, { ...candidate, source, metadata });
}

async function archiveCandidates(provider: DiscoveryProvider, mode: DiscoveryMode, jobId: string, onProgress: (progress: { archiveDomain: string; archiveRowsSeen: number; archiveCandidatesFound: number; archivePage?: number; archivePages?: number; archiveLastUrl?: string }) => Promise<void>, since?: Date, cancelSignal?: AbortSignal) {
  const seen = new Map<string, Candidate>();
  const fromDate = since ?? new Date(Date.now() - 30 * 86_400_000);
  const from = mode === 'recent' ? `&from=${fromDate.toISOString().slice(0, 10).replaceAll('-', '')}` : '';
  let rowsSeen = 0;
  for (const domain of domains[provider]) {
    throwIfCancelled(cancelSignal);
    // CDX pageSize counts zipnum blocks, not result rows. The default-sized
    // domain query returns 503 for this provider, while pageSize=1 succeeds.
    const query = `url=${encodeURIComponent(domain)}&matchType=domain&fl=original&collapse=urlkey&output=json&filter=statuscode:200${from}&pageSize=1`;
    // showNumPages is a special CDX response: do not include output/fl/collapse
    // fields, or the server returns normal rows instead of the page count.
    const pageCountQuery = `url=${encodeURIComponent(domain)}&matchType=domain&pageSize=1${from}&showNumPages=true`;
    const pageCountUrl = `https://web.archive.org/cdx/search/cdx?${pageCountQuery}`;
    const countStartedAt = Date.now();
    console.warn(`[worker] ATS discovery ${jobId}: BEGIN Internet Archive page-count request (${domain})`);
    const countHeartbeat = setInterval(() => console.warn(`[worker] ATS discovery ${jobId}: Internet Archive page-count request still in flight (${domain}; ${Math.round((Date.now() - countStartedAt) / 1000)}s)`), 15_000);
    let pageCountResponse: Awaited<ReturnType<typeof request>>;
    try {
      pageCountResponse = await request(pageCountUrl, {}, 3, 60_000, cancelSignal);
    } finally {
      clearInterval(countHeartbeat);
    }
    console.warn(`[worker] ATS discovery ${jobId}: END Internet Archive page-count request (${domain}); HTTP ${pageCountResponse.status}; ${Date.now() - countStartedAt}ms`);
    if (pageCountResponse.status < 200 || pageCountResponse.status >= 300) {
      throw new Error(`Internet Archive page count returned HTTP ${pageCountResponse.status} for ${domain}: ${pageCountResponse.body.slice(0, 200)}`);
    }
    const pageCount = Number(pageCountResponse.body.trim());
    if (!Number.isSafeInteger(pageCount) || pageCount < 0) {
      throw new Error(`Internet Archive returned an invalid page count for ${domain}: ${pageCountResponse.body.slice(0, 200)}`);
    }
    console.warn(`[worker] ATS discovery ${jobId}: Internet Archive ${provider} ${domain}: ${pageCount} pages to scan`);
    let page = 0;
    while (page < pageCount) {
      throwIfCancelled(cancelSignal);
      let pageRows = 0;
      const endpoint = `https://web.archive.org/cdx/search/cdx?${query}&page=${page}`;
      const state = { depth: 0, inString: false, escaped: false, row: undefined as string | undefined };
      let pending: Candidate[] = [];
      let header = true;
      pageRows = 0;
      let heartbeatCount = 0;
      const heartbeat = setInterval(() => {
        heartbeatCount += 1;
        console.warn(`[worker] ATS discovery ${jobId}: archive page ${page + 1} heartbeat ${domain}; ${rowsSeen} rows; DB pool total=${pool.totalCount} idle=${pool.idleCount} waiting=${pool.waitingCount}`);
        void onProgress({ archiveDomain: domain, archiveRowsSeen: rowsSeen, archiveCandidatesFound: seen.size, archivePage: page + 1, archivePages: pageCount })
          .catch((error) => console.error(`[worker] ATS discovery ${jobId} progress heartbeat failed`, error));
      }, 15_000);
      const flush = async () => { for (const candidate of pending) { throwIfCancelled(cancelSignal); await upsertCandidate(candidate, jobId); } pending = []; };
      const pageStartedAt = Date.now();
      let pageSucceeded = false;
      try {
        console.warn(`[worker] ATS discovery ${jobId}: BEGIN archive page ${page + 1} (${domain})`);
        await streamRequest(endpoint, async (chunk) => consumeJsonArrayRows(chunk, state, async (row) => {
          rowsSeen += 1;
          if (header) { header = false; return; }
          pageRows += 1;
          const value = row[0];
          if (typeof value === 'string') {
            const before = seen.size;
            addUrl(seen, provider, value, 'internet_archive_cdx', { domain, mode, page });
            if (seen.size > before) pending.push(seen.get(`${provider}:${extractAtsBoardFromUrl(value)?.identifier.toLowerCase()}`)!);
          }
          if (pending.length >= 25) await flush();
          if (rowsSeen % 100 === 0) await onProgress({ archiveDomain: domain, archiveRowsSeen: rowsSeen, archiveCandidatesFound: seen.size, archivePage: page + 1, archiveLastUrl: typeof value === 'string' ? value : undefined });
        }), async (status) => console.warn(`[worker] ATS discovery ${jobId}: archive HTTP ${status} after ${Date.now() - pageStartedAt}ms (${domain}; page ${page + 1}/${pageCount})`), 4, 90_000, cancelSignal);
        pageSucceeded = true;
      } finally {
        clearInterval(heartbeat);
        console.warn(`[worker] ATS discovery ${jobId}: ${pageSucceeded ? 'END' : 'FAIL'} archive page ${page + 1} (${domain}); ${Date.now() - pageStartedAt}ms; ${pageRows} page rows; ${rowsSeen} rows total`);
      }
      await flush();
      await onProgress({ archiveDomain: domain, archiveRowsSeen: rowsSeen, archiveCandidatesFound: seen.size, archivePage: page + 1, archivePages: pageCount });
      page += 1;
    }
    console.warn(`[worker] ATS discovery ${jobId}: Internet Archive exhausted ${provider} ${domain}; ${pageCount} pages; ${seen.size} candidates`);
  }
  if (mode === 'recent') {
    for (const domain of domains[provider]) {
      throwIfCancelled(cancelSignal);
      const response = await request(`https://urlscan.io/api/v1/search/?q=page.domain%3A${encodeURIComponent(domain)}&size=10000`, {}, 2, 60_000, cancelSignal);
      if (response.status >= 400) continue;
      const results = (JSON.parse(response.body) as { results?: Array<{ page?: { url?: string } }> }).results ?? [];
      for (const result of results) if (result.page?.url) addUrl(seen, provider, result.page.url, 'urlscan', { domain, mode });
    }
  }
  return [...seen.values()];
}

async function commonCrawlCandidates(provider: DiscoveryProvider, jobId: string, cancelSignal?: AbortSignal) {
  const seen = new Map<string, Candidate>();
  const collectionsResponse = await request('https://index.commoncrawl.org/collinfo.json', {}, 3, 60_000, cancelSignal);
  if (collectionsResponse.status < 200 || collectionsResponse.status >= 300) throw new Error(`Common Crawl collections returned HTTP ${collectionsResponse.status}`);
  const collections = JSON.parse(collectionsResponse.body) as Array<{ 'cdx-api': string }>;
  const cdx = collections[0]?.['cdx-api']; if (!cdx) return [];
  for (const domain of domains[provider]) {
    throwIfCancelled(cancelSignal);
    // Match the registered domain and its tenant subdomains. A prefix query
    // like "domain/*" only searches the exact host and misses ATS tenants
    // hosted on subdomains (for example, company.wd1.myworkdayjobs.com).
    const baseQuery = `url=${encodeURIComponent(domain)}&matchType=domain&output=json&fl=url&pageSize=1`;
    const countStartedAt = Date.now();
    console.warn(`[worker] ATS discovery ${jobId}: BEGIN Common Crawl page-count request (${provider}; ${domain})`);
    const countHeartbeat = setInterval(() => console.warn(`[worker] ATS discovery ${jobId}: Common Crawl page-count request still in flight (${provider}; ${domain}; ${Math.round((Date.now() - countStartedAt) / 1000)}s)`), 15_000);
    let pageCountResponse: Awaited<ReturnType<typeof request>>;
    try {
      pageCountResponse = await request(`${cdx}?${baseQuery}&showNumPages=true`, {}, 3, 60_000, cancelSignal);
    } finally {
      clearInterval(countHeartbeat);
    }
    console.warn(`[worker] ATS discovery ${jobId}: END Common Crawl page-count request (${provider}; ${domain}); HTTP ${pageCountResponse.status}; ${Date.now() - countStartedAt}ms`);
    if (pageCountResponse.status < 200 || pageCountResponse.status >= 300) {
      throw new Error(`Common Crawl page count returned HTTP ${pageCountResponse.status} for ${domain}: ${pageCountResponse.body.slice(0, 200)}`);
    }
    let pageCount = Number.NaN;
    const pageCountBody = pageCountResponse.body.trim();
    try {
      const parsed = JSON.parse(pageCountBody) as number | { pages?: number };
      pageCount = typeof parsed === 'number' ? parsed : Number(parsed.pages);
    } catch {
      pageCount = Number(pageCountBody);
    }
    if (!Number.isSafeInteger(pageCount) || pageCount < 0) throw new Error(`Common Crawl returned an invalid page count for ${domain}: ${pageCountResponse.body.slice(0, 200)}`);
    console.warn(`[worker] ATS discovery ${jobId}: Common Crawl ${provider} ${domain}: ${pageCount} pages to scan`);
    for (let page = 0; page < pageCount; page += 1) {
      throwIfCancelled(cancelSignal);
      const pageStartedAt = Date.now();
      console.warn(`[worker] ATS discovery ${jobId}: BEGIN Common Crawl ${provider} ${domain} page ${page + 1}/${pageCount}`);
      const response = await request(`${cdx}?${baseQuery}&page=${page}`, {}, 3, 60_000, cancelSignal);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Common Crawl page ${page + 1}/${pageCount} returned HTTP ${response.status} for ${domain}: ${response.body.slice(0, 200)}`);
      }
      if (!response.body.trim()) {
        throw new Error(`Common Crawl page ${page + 1}/${pageCount} was unexpectedly empty for ${domain}`);
      }
      let rows = 0;
      for (const line of response.body.split('\n')) {
        if (!line.trim()) continue;
        let value = '';
        try {
          value = (JSON.parse(line) as { url?: string }).url ?? '';
        } catch { /* ignore malformed index rows */ }
        if (!value) continue;
        const before = seen.size;
        addUrl(seen, provider, value, 'common_crawl_cdx', { domain, page, collection: cdx });
        if (seen.size > before) await upsertCandidate(seen.get(`${provider}:${extractAtsBoardFromUrl(value)?.identifier.toLowerCase()}`)!, jobId);
        rows += 1;
      }
      console.warn(`[worker] ATS discovery ${jobId}: END Common Crawl ${provider} ${domain} page ${page + 1}/${pageCount}; ${Date.now() - pageStartedAt}ms; ${rows} rows; ${seen.size} candidates`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    console.warn(`[worker] ATS discovery ${jobId}: Common Crawl exhausted ${provider} ${domain}; ${pageCount} pages; ${seen.size} candidates`);
  }
  return [...seen.values()];
}

async function upsertCandidate(candidate: Candidate, jobId?: string) {
  await pool.query(`INSERT INTO listing_discovery_candidates (provider, board_identifier, board_url, employer_name, discovery_source, status, metadata, source_url, discovery_job_id)
    VALUES ($1,$2,$3,$4,$5,'candidate',$6,$7,$8)
    ON CONFLICT (provider, board_identifier) DO UPDATE SET board_url=EXCLUDED.board_url, employer_name=CASE WHEN listing_discovery_candidates.employer_name='' THEN EXCLUDED.employer_name ELSE listing_discovery_candidates.employer_name END, discovery_source=CASE WHEN listing_discovery_candidates.discovery_source='manual' THEN EXCLUDED.discovery_source ELSE listing_discovery_candidates.discovery_source END, metadata=listing_discovery_candidates.metadata || EXCLUDED.metadata, source_url=CASE WHEN listing_discovery_candidates.source_url='' THEN EXCLUDED.source_url ELSE listing_discovery_candidates.source_url END, last_seen_at=now(), discovery_job_id=COALESCE(EXCLUDED.discovery_job_id, listing_discovery_candidates.discovery_job_id), next_validation_at=CASE WHEN listing_discovery_candidates.status='candidate' THEN GREATEST(listing_discovery_candidates.next_validation_at, now()) ELSE listing_discovery_candidates.next_validation_at END, updated_at=now()`, [candidate.provider, candidate.identifier, candidate.boardUrl, candidate.identifier, candidate.source, JSON.stringify(candidate.metadata ?? {}), candidate.sourceUrl, jobId ?? null]);
}

async function extractExistingOpportunityUrls(jobId: string, since?: Date) {
  const result = await pool.query(`SELECT id, source_url, text, signal_category FROM opportunities${since ? ' WHERE first_seen_at >= $1' : ''}`, since ? [since] : []);
  for (const row of result.rows) for (const candidate of extractAtsBoardsFromText(`${row.source_url ?? ''}\n${row.text ?? ''}`)) await upsertCandidate({ ...candidate, source: `post_url:${row.signal_category}`, metadata: { opportunityId: row.id, signalCategory: row.signal_category } }, jobId);
}

async function importCandidate(row: { id: string; provider: DiscoveryProvider; board_identifier: string; board_url: string; employer_name: string; discovery_source: string }) {
    const identity = ['greenhouse', 'ashby', 'lever'].includes(row.provider) ? await resolveAtsBoardIdentity(row.provider as 'greenhouse' | 'ashby' | 'lever', row.board_identifier, [], row.employer_name) : { name: row.employer_name, confidence: 'low' as const, sources: [], evidence: {} };
  await withTransaction(async (client) => {
    const existingBoard = await client.query('SELECT id, employer_id FROM job_boards WHERE provider=$1 AND board_identifier=$2', [row.provider, row.board_identifier]);
    const employerId = await ensureEmployerForBoard(client, {
      currentEmployerId: existingBoard.rows[0]?.employer_id ?? null,
      provider: row.provider as 'greenhouse' | 'ashby' | 'lever',
      boardIdentifier: row.board_identifier,
      identity,
      provisionalName: row.employer_name || row.board_identifier
    });
    const board = await client.query(`INSERT INTO job_boards (employer_id, provider, board_identifier, board_url, discovery_source) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (provider, board_identifier) DO UPDATE SET employer_id=$1, board_url=EXCLUDED.board_url, discovery_source=EXCLUDED.discovery_source, updated_at=now() RETURNING id`, [employerId, row.provider, row.board_identifier, row.board_url, `discovery:${row.discovery_source}`]);
    await client.query(`UPDATE listing_discovery_candidates SET status='imported', imported_board_id=$2, updated_at=now() WHERE id=$1`, [row.id, board.rows[0].id]);
  });
}

async function validateCandidate(row: { id: string; provider: DiscoveryProvider; board_identifier: string; board_url: string; employer_name: string; discovery_source: string; validation_attempts: number }) {
  let status = 200;
  let errorMessage: string | null = null;
  try {
    // HEAD responses are not a reliable indication that the listings endpoint
    // works. Use the exact GET and parser that the polling worker uses.
    await fetchAtsBoard(row.provider, row.board_identifier);
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    const matchedStatus = errorMessage.match(/HTTP (\d{3})/);
    status = matchedStatus ? Number(matchedStatus[1]) : 0;
  }
  const valid = status >= 200 && status < 300;
  await pool.query(`UPDATE listing_discovery_candidates SET validation_attempts=validation_attempts+1, last_validation_at=now(), last_validation_status=$2, status=CASE WHEN $2 BETWEEN 200 AND 299 THEN 'validated' WHEN $2=404 THEN 'rejected' ELSE 'candidate' END, next_validation_at=CASE WHEN $2 BETWEEN 200 AND 299 OR $2=404 THEN now() ELSE now() + interval '1 hour' END, last_error=CASE WHEN $2 BETWEEN 200 AND 299 OR $2=404 THEN NULL ELSE $3 END, updated_at=now() WHERE id=$1`, [row.id, status, valid ? null : errorMessage ?? `HTTP ${status}`]);
  if (valid) await importCandidate(row);
  return valid;
}

async function updateJob(jobId: string, values: Record<string, unknown>) {
  const assignments = Object.keys(values).map((key, index) => `${key}=$${index + 2}`); await pool.query(`UPDATE listing_discovery_jobs SET ${assignments.join(',')}, updated_at=now() WHERE id=$1`, [jobId, ...Object.values(values)]);
}

async function updateRunningJob(jobId: string, values: Record<string, unknown>) {
  const assignments = Object.keys(values).map((key, index) => `${key}=$${index + 2}`);
  const result = await pool.query(`UPDATE listing_discovery_jobs SET ${assignments.join(',')}, updated_at=now() WHERE id=$1 AND status='running'`, [jobId, ...Object.values(values)]);
  return result.rowCount === 1;
}

function scheduleDiscoveryRetry(delayMs = 3_600_000) {
  if (discoveryRetryTimer) return;
  discoveryRetryTimer = setTimeout(() => { discoveryRetryTimer = undefined; void runDiscoveryCycle(config.listingDiscoveryIntervalMs).catch((error) => console.error('listing discovery retry failed', error)); }, Math.max(3_600_000, delayMs));
}

async function refreshJobCounts(jobId: string) {
  const counts = await pool.query(`SELECT count(*)::int AS seen, count(*) FILTER (WHERE status IN ('validated','imported'))::int AS validated, count(*) FILTER (WHERE status='imported')::int AS imported FROM listing_discovery_candidates WHERE discovery_job_id=$1`, [jobId]);
  await updateJob(jobId, { candidates_seen: counts.rows[0].seen, candidates_validated: counts.rows[0].validated, boards_imported: counts.rows[0].imported });
}

export async function createDiscoveryJob(mode: DiscoveryMode = 'recent', selectedProviders: string[] = providers, archiveSource: DiscoveryArchiveSource = 'internet_archive_then_common_crawl') {
  const active = await pool.query(`SELECT * FROM listing_discovery_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1`);
  if (!active.rows[0]) {
    const resumable = await pool.query(`SELECT j.* FROM listing_discovery_jobs j WHERE j.status='failed' AND EXISTS (SELECT 1 FROM listing_discovery_candidates c WHERE c.discovery_job_id=j.id AND c.status='candidate') ORDER BY j.updated_at DESC LIMIT 1`);
    if (resumable.rows[0]) {
      const cursor = { ...(resumable.rows[0].cursor ?? {}), archiveSource };
      await updateJob(resumable.rows[0].id, { status: 'queued', last_error: null, cursor: JSON.stringify(cursor) });
      return { ...resumable.rows[0], status: 'queued', last_error: null, cursor };
    }
  }
  const selected = selectedProviders.filter((value): value is DiscoveryProvider => providers.includes(value as DiscoveryProvider));
  const result = await pool.query(`INSERT INTO listing_discovery_jobs (mode, providers, cursor) VALUES ($1,$2,$3) RETURNING *`, [mode, JSON.stringify(selected.length ? selected : providers), JSON.stringify({ archiveSource })]);
  return result.rows[0];
}

export async function cancelDiscoveryJob(jobId: string) {
  const result = await pool.query(`UPDATE listing_discovery_jobs
    SET status='paused', cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('phase',CASE WHEN status='running' THEN 'cancel_requested' ELSE 'cancelled' END,'cancelRequestedAt',now()), updated_at=now()
    WHERE id=$1 AND status IN ('queued','running') RETURNING *`, [jobId]);
  if (result.rows[0]) events.emit('listing-discovery', { jobId, status: 'paused' });
  return result.rows[0] ?? null;
}

async function runDiscoveryJob(jobId: string) {
  const claimed = await pool.query(`UPDATE listing_discovery_jobs SET status='running', started_at=COALESCE(started_at,now()), updated_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING *`, [jobId]); const job = claimed.rows[0]; if (!job) return;
  console.warn(`[worker] ATS discovery ${jobId} started (${job.mode}; ${(job.providers as string[]).join(', ')})`);
  const selected = (job.providers as string[]).filter((value): value is DiscoveryProvider => providers.includes(value as DiscoveryProvider));
  const cursor = (job.cursor ?? {}) as { collected?: string[]; postsExtracted?: boolean; currentProvider?: DiscoveryProvider; phase?: string; validationProcessed?: number; validationTotal?: number; retryAt?: string; archiveSource?: DiscoveryArchiveSource };
  const archiveSource = cursor.archiveSource === 'common_crawl_only' ? 'common_crawl_only' : 'internet_archive_then_common_crawl';
  const cancelController = new AbortController();
  let cancellationCheckRunning = false;
  const cancellationCheck = setInterval(() => {
    if (cancellationCheckRunning || cancelController.signal.aborted) return;
    cancellationCheckRunning = true;
    void pool.query('SELECT status FROM listing_discovery_jobs WHERE id=$1', [jobId])
      .then((result) => {
        if (result.rows[0]?.status === 'paused') {
          console.warn(`[worker] ATS discovery ${jobId}: cancellation requested; stopping current work`);
          cancelController.abort(new DiscoveryCancelledError());
        }
      })
      .catch((error) => console.error(`[worker] ATS discovery ${jobId} cancellation check failed`, error))
      .finally(() => { cancellationCheckRunning = false; });
  }, 5_000);
  console.warn(`[worker] ATS discovery ${jobId}: archive source ${archiveSource}`);
  if (cursor.collected?.length) console.warn(`[worker] ATS discovery ${jobId}: resuming; already collected ${cursor.collected.join(', ')}`);
  try {
    let recentSince: Date | undefined;
    if (job.mode === 'recent') {
      const previous = await pool.query(`SELECT max(finished_at) AS finished_at FROM listing_discovery_jobs WHERE status='completed' AND id <> $1`, [jobId]);
      recentSince = previous.rows[0]?.finished_at ? new Date(previous.rows[0].finished_at) : undefined;
    }
    if (!cursor.postsExtracted) { cursor.phase = 'extracting_posts'; await updateJob(jobId, { cursor: JSON.stringify(cursor) }); await extractExistingOpportunityUrls(jobId, recentSince); cursor.postsExtracted = true; await updateJob(jobId, { cursor: JSON.stringify(cursor) }); }
    let collectionError: string | undefined;
    for (const provider of selected) {
      throwIfCancelled(cancelController.signal);
      if (cursor.collected?.includes(provider)) {
        console.warn(`[worker] ATS discovery ${jobId}: skipping ${provider}; already recorded in cursor.collected`);
        continue;
      }
      cursor.currentProvider = provider;
      cursor.phase = 'collecting_archive';
      await updateJob(jobId, { cursor: JSON.stringify(cursor) });
      let candidates: Candidate[];
      let streamed = false;
      try {
        if (archiveSource === 'common_crawl_only') {
          candidates = await commonCrawlCandidates(provider, jobId, cancelController.signal);
          streamed = true;
        } else {
          candidates = await archiveCandidates(provider, job.mode as DiscoveryMode, jobId, async (progress) => {
            Object.assign(cursor, progress);
            await updateJob(jobId, { cursor: JSON.stringify(cursor) });
          }, recentSince, cancelController.signal);
          streamed = true;
        }
        throwIfCancelled(cancelController.signal);
      } catch (error) {
        throwIfCancelled(cancelController.signal);
        if (archiveSource === 'common_crawl_only') {
          collectionError = `${provider}: Common Crawl: ${error instanceof Error ? error.message : String(error)}`;
          console.error(`[worker] ATS discovery ${jobId}: Common Crawl failed for ${provider} (${collectionError})`);
          break;
        }
        console.warn(`[worker] ATS discovery ${jobId}: Internet Archive failed for ${provider}; trying Common Crawl (${error instanceof Error ? error.message : String(error)})`);
        try {
          candidates = await commonCrawlCandidates(provider, jobId, cancelController.signal);
        } catch (fallbackError) {
          throwIfCancelled(cancelController.signal);
          collectionError = `${provider}: ${fallbackError instanceof Error ? fallbackError.message : error instanceof Error ? error.message : String(error)}`;
          console.error(`[worker] ATS discovery ${jobId}: Common Crawl failed for ${provider} (${collectionError})`);
          break;
        }
        if (!candidates.length) { collectionError = `${provider}: ${error instanceof Error ? error.message : String(error)}`; break; }
      }
      if (!streamed) for (const candidate of candidates) await upsertCandidate(candidate, jobId);
      cursor.collected = [...(cursor.collected ?? []), provider]; delete cursor.currentProvider; delete cursor.retryAt;
      await updateJob(jobId, { cursor: JSON.stringify(cursor), request_count: Number(job.request_count) + candidates.length });
      console.warn(`[worker] ATS discovery ${jobId}: collected ${provider} (${candidates.length} candidate boards)`);
      await refreshJobCounts(jobId);
    }
    await pool.query(`UPDATE listing_discovery_candidates SET discovery_job_id=$1 WHERE discovery_job_id IS NULL AND status='candidate'`, [jobId]);
    throwIfCancelled(cancelController.signal);
    const candidates = await pool.query(`SELECT id, provider, board_identifier, board_url, employer_name, discovery_source, validation_attempts FROM listing_discovery_candidates WHERE discovery_job_id=$1 AND status='candidate' AND next_validation_at <= now() ORDER BY created_at LIMIT 200`, [jobId]);
    cursor.phase = 'validating'; cursor.validationProcessed = 0; cursor.validationTotal = candidates.rows.length; await updateJob(jobId, { cursor: JSON.stringify(cursor) });
    let errors = 0;
    let completed = 0;
    let progressWrite = Promise.resolve();
    await runWithConcurrency(candidates.rows, config.listingDiscoveryValidationConcurrency, async (row) => {
      throwIfCancelled(cancelController.signal);
      try { await validateCandidate(row); }
      catch { errors += 1; }
      completed += 1;
      if (completed % 20 === 0 || completed === candidates.rows.length) {
        const processed = completed;
        progressWrite = progressWrite.then(async () => {
          cursor.validationProcessed = processed;
          await refreshJobCounts(jobId);
          await updateJob(jobId, { cursor: JSON.stringify(cursor) });
        });
        await progressWrite;
      }
    });
    await progressWrite;
    throwIfCancelled(cancelController.signal);
    await refreshJobCounts(jobId);
    console.warn(`[worker] ATS discovery ${jobId}: validation batch complete (${completed} processed, ${errors} errors)`);
    const remaining = await pool.query(`SELECT count(*)::int AS count FROM listing_discovery_candidates WHERE discovery_job_id=$1 AND status='candidate'`, [jobId]);
    let transitioned = false;
    if (remaining.rows[0].count === 0 && !collectionError && selected.every((value) => cursor.collected?.includes(value))) { cursor.phase = 'completed'; transitioned = await updateRunningJob(jobId, { status: 'completed', finished_at: new Date(), error_count: errors, last_error: null, cursor: JSON.stringify(cursor) }); }
    else {
      cursor.phase = collectionError ? 'waiting_retry' : 'waiting_validation';
      if (collectionError) cursor.retryAt = new Date(Date.now() + 3_600_000).toISOString();
      else delete cursor.retryAt;
      transitioned = await updateRunningJob(jobId, { status: 'queued', error_count: errors, last_error: collectionError ?? null, cursor: JSON.stringify(cursor) });
      if (transitioned) scheduleDiscoveryRetry();
    }
    if (!transitioned) {
      const current = await pool.query('SELECT status FROM listing_discovery_jobs WHERE id=$1', [jobId]);
      if (current.rows[0]?.status === 'paused') {
        cursor.phase = 'cancelled';
        delete cursor.currentProvider;
        await updateJob(jobId, { cursor: JSON.stringify(cursor) });
      }
    }
    if (transitioned) events.emit('listing-discovery', { jobId, status: remaining.rows[0].count === 0 && !collectionError ? 'completed' : 'queued' });
  } catch (error) {
    if (cancelController.signal.aborted || error instanceof DiscoveryCancelledError) {
      cursor.phase = 'cancelled';
      delete cursor.currentProvider;
      await updateJob(jobId, { status: 'paused', cursor: JSON.stringify(cursor) });
      console.warn(`[worker] ATS discovery ${jobId}: cancelled`);
      events.emit('listing-discovery', { jobId, status: 'paused' });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[worker] ATS discovery ${jobId} failed: ${message}`);
    const failed = await updateRunningJob(jobId, { status: 'failed', last_error: message, error_count: Number(job.error_count) + 1 });
    if (failed) events.emit('listing-discovery', { jobId, status: 'failed' });
  } finally {
    clearInterval(cancellationCheck);
  }
}

async function runDiscoveryCycle(intervalMs: number) {
  if (discoveryRunning) return; discoveryRunning = true;
  try {
    const active = await pool.query(`SELECT j.* FROM listing_discovery_jobs j
      WHERE j.status IN ('queued','running')
        AND NOT (j.status='queued' AND (
          (j.cursor->>'phase'='waiting_retry' AND NULLIF(j.cursor->>'retryAt','')::timestamptz > now())
          OR (j.cursor->>'phase'='waiting_validation'
            AND EXISTS (SELECT 1 FROM listing_discovery_candidates c WHERE c.discovery_job_id=j.id AND c.status='candidate')
            AND NOT EXISTS (SELECT 1 FROM listing_discovery_candidates c WHERE c.discovery_job_id=j.id AND c.status='candidate' AND c.next_validation_at <= now()))
        ))
      ORDER BY j.created_at LIMIT 1`);
    let job = active.rows[0];
    if (!job) {
      if (!(await shouldRunDiscoveryOnStartup(intervalMs))) return;
      const completed = await pool.query(`SELECT 1 FROM listing_discovery_jobs WHERE status='completed' LIMIT 1`);
      job = await createDiscoveryJob(completed.rows.length ? 'recent' : 'full', providers, await scheduledArchiveSource());
    }
    const cursor = (job.cursor ?? {}) as { phase?: string; retryAt?: string };
    if (cursor.phase === 'waiting_retry' && cursor.retryAt) {
      const retryAt = new Date(cursor.retryAt).getTime();
      if (Number.isFinite(retryAt) && retryAt > Date.now()) {
        if (!discoveryRetryTimer) {
          console.warn(`[worker] ATS discovery ${job.id}: collection retry scheduled at ${new Date(retryAt).toISOString()}`);
          scheduleDiscoveryRetry(retryAt - Date.now());
        }
        return;
      }
    }
    if (cursor.phase === 'waiting_validation') {
      const pending = await pool.query(`SELECT count(*) FILTER (WHERE next_validation_at <= now())::int AS due, min(next_validation_at) FILTER (WHERE status='candidate') AS next_at FROM listing_discovery_candidates WHERE discovery_job_id=$1 AND status='candidate'`, [job.id]);
      if (pending.rows[0].due === 0 && pending.rows[0].next_at) {
        const nextAt = new Date(pending.rows[0].next_at).getTime();
        const delay = Math.max(1_000, nextAt - Date.now());
        if (!discoveryRetryTimer) {
          console.warn(`[worker] ATS discovery ${job.id}: no candidates due; next validation retry at ${new Date(nextAt).toISOString()}`);
          scheduleDiscoveryRetry(delay);
        }
        return;
      }
    }
    await runDiscoveryJob(job.id);
  } finally { discoveryRunning = false; }
}

async function shouldRunDiscoveryOnStartup(intervalMs: number) {
  const active = await pool.query(`SELECT 1 FROM listing_discovery_jobs WHERE status IN ('queued','running') LIMIT 1`);
  if (active.rows[0]) return true;
  const latest = await pool.query(`SELECT finished_at, updated_at FROM listing_discovery_jobs ORDER BY updated_at DESC LIMIT 1`);
  if (!latest.rows[0]) return true;
  const lastActivity = latest.rows[0].finished_at ?? latest.rows[0].updated_at;
  return Date.now() - new Date(lastActivity).getTime() >= intervalMs;
}

async function scheduledArchiveSource(): Promise<DiscoveryArchiveSource> {
  const result = await pool.query(`SELECT cursor->>'archiveSource' AS archive_source FROM listing_discovery_jobs
    WHERE cursor->>'archiveSource' IN ('internet_archive_then_common_crawl','common_crawl_only')
    ORDER BY updated_at DESC LIMIT 1`);
  return result.rows[0]?.archive_source === 'common_crawl_only' ? 'common_crawl_only' : 'internet_archive_then_common_crawl';
}

export async function startListingDiscovery(intervalMs: number) {
  if (!opportunityListener) { opportunityListener = (data) => { const row = data as { source_url?: string; text?: string; signal_category?: string }; void Promise.all(extractAtsBoardsFromText(`${row.source_url ?? ''}\n${row.text ?? ''}`).map((candidate) => upsertCandidate({ ...candidate, source: `post_event:${row.signal_category ?? 'unknown'}` }))).catch((error) => console.error('ATS URL discovery failed', error)); }; events.on('opportunity', opportunityListener); }
  if (await shouldRunDiscoveryOnStartup(intervalMs)) void runDiscoveryCycle(intervalMs).catch((error) => console.error('listing discovery failed', error));
  return setInterval(() => void runDiscoveryCycle(intervalMs).catch((error) => console.error('listing discovery failed', error)), Math.min(intervalMs, 15_000));
}

export async function getDiscoveryJobs(limit = 20) { return (await pool.query('SELECT * FROM listing_discovery_jobs ORDER BY created_at DESC LIMIT $1', [Math.min(100, Math.max(1, limit))])).rows; }
