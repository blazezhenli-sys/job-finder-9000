import { createWriteStream } from 'node:fs';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';

type Provider = 'greenhouse' | 'ashby' | 'lever' | 'workday' | 'workable' | 'jazzhr' | 'successfactors' | 'bamboohr' | 'zoho_recruit' | 'manatal';
type Board = { provider: Provider; board_identifier: string; board_url: string; employer_name: string; source_url: string };

const providers: Provider[] = ['greenhouse', 'ashby', 'lever', 'workday', 'workable', 'jazzhr', 'successfactors', 'bamboohr', 'zoho_recruit', 'manatal'];
const domains: Record<Provider, string[]> = {
  greenhouse: ['boards.greenhouse.io', 'job-boards.greenhouse.io'], ashby: ['jobs.ashbyhq.com'], lever: ['jobs.lever.co'],
  workday: ['myworkdayjobs.com'], workable: ['apply.workable.com'], jazzhr: ['applytojob.com'],
  successfactors: ['successfactors.com', 'successfactors.eu'], bamboohr: ['bamboohr.com'], zoho_recruit: ['zohorecruit.com'], manatal: ['careers-page.com']
};
const junk = new Set(['api', 'static', 'assets', 'favicon.ico', 'robots.txt', 'sitemap.xml', 'embed', 'css', 'js', 'images', 'img']);
const userAgent = 'hiring-signal-local-board-export/0.1';
const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

function boardFromUrl(value: string): Board | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  let provider: Provider | undefined;
  let identifier = '';
  let boardUrl = '';
  if (host.endsWith('.myworkdayjobs.com')) {
    provider = 'workday';
    const parts = url.pathname.split('/').filter(Boolean);
    const cxs = parts.indexOf('cxs');
    if (cxs >= 0 && parts[cxs + 1] && parts[cxs + 2]) {
      identifier = `${host}|${parts[cxs + 1]}|${parts[cxs + 2]}`;
      boardUrl = value;
    } else {
      const locale = parts.findIndex((part) => /^en[-_]\w+$/i.test(part));
      const tenant = host.slice(0, -'.myworkdayjobs.com'.length).split('.')[0];
      if (!tenant || locale < 0 || !parts[locale + 1]) return null;
      identifier = `${host}|${tenant}|${parts[locale + 1]}`;
      boardUrl = `${url.origin}/${parts[locale]}/${parts[locale + 1]}`;
    }
  } else if (host.endsWith('.bamboohr.com')) {
    provider = 'bamboohr'; identifier = host.split('.')[0]; boardUrl = `https://${host}/careers`;
  } else if (host.endsWith('.applytojob.com')) {
    provider = 'jazzhr'; identifier = host; boardUrl = `https://${host}/apply`;
  } else if (host.endsWith('.zohorecruit.com')) {
    provider = 'zoho_recruit'; identifier = host; boardUrl = `https://${host}/jobs/Careers`;
  } else if (/^career\d+\.successfactors\.(?:com|eu)$/i.test(host) && (url.pathname.toLowerCase() === '/sfcareer/jobreqcareer' || url.pathname.toLowerCase() === '/career') && url.searchParams.get('career_ns')?.toLowerCase() === 'job_listing' && url.searchParams.has('company')) {
    provider = 'successfactors';
    const company = url.searchParams.get('company')!.trim();
    if (!/^[a-z0-9_-]{2,80}$/i.test(company)) return null;
    const site = url.searchParams.get('site')?.trim();
    const locale = url.searchParams.get('rcm_site_locale') || url.searchParams.get('lang');
    const listingUrl = new URL('/career', url.origin);
    listingUrl.searchParams.set('career_ns', 'job_listing');
    listingUrl.searchParams.set('company', company);
    listingUrl.searchParams.set('navBarLevel', 'JOB_SEARCH');
    if (site) listingUrl.searchParams.set('site', site);
    if (locale) listingUrl.searchParams.set('rcm_site_locale', locale);
    identifier = listingUrl.toString(); boardUrl = identifier;
  } else if (host === 'apply.workable.com') {
    provider = 'workable'; identifier = url.pathname.split('/').filter(Boolean)[0] ?? ''; boardUrl = `https://apply.workable.com/${identifier}`;
  } else if (host === 'careers-page.com') {
    provider = 'manatal'; identifier = url.pathname.split('/').filter(Boolean)[0] ?? ''; boardUrl = `https://careers-page.com/${identifier}`;
  } else {
    provider = Object.entries(domains).find(([, hosts]) => hosts.some((domain) => host === domain || host.endsWith(`.${domain}`)))?.[0] as Provider | undefined;
    if (!provider) return null;
    const slug = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] ?? '').trim();
    if (!slug || junk.has(slug.toLowerCase()) || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,100}$/.test(slug)) return null;
    if (provider === 'successfactors') return null;
    identifier = slug;
    boardUrl = `https://${host}/${encodeURIComponent(slug)}`;
  }
  if (!provider || !identifier || identifier.length > 300) return null;
  if (provider === 'ashby' && identifier.toLowerCase().startsWith('root.')) return null;
  return { provider, board_identifier: identifier, board_url: boardUrl, employer_name: provider === 'successfactors' ? new URL(identifier).searchParams.get('company') ?? identifier : identifier, source_url: value };
}

function retryDelay(attempt: number, retryAfter?: string | null) {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const dateDelay = Date.parse(retryAfter) - Date.now();
    const ms = Number.isFinite(seconds) ? seconds * 1000 : dateDelay;
    if (Number.isFinite(ms) && ms > 0) return Math.min(120_000, ms);
  }
  return Math.min(120_000, 5_000 * 2 ** (attempt - 1));
}

async function fetchWithRetry(url: string, label: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': userAgent, Accept: 'application/json,text/plain' }, signal: AbortSignal.timeout(90_000) });
      if (response.ok) return response;
      const body = await response.text();
      const error = new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
      if (!retryableStatuses.has(response.status) || attempt === 6 || ([502, 504].includes(response.status) && attempt === 3)) throw error;
      lastError = error;
      const delay = retryDelay(attempt, response.headers.get('retry-after'));
      console.warn(`${label} returned HTTP ${response.status} on attempt ${attempt}/6; retrying in ${Math.ceil(delay / 1000)}s`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    } catch (error) {
      lastError = error;
      if (attempt === 6 || (attempt === 3 && error instanceof Error && /^HTTP (502|504):/.test(error.message)) || (error instanceof Error && /^HTTP (?!408|425|429|500|502|503|504)/.test(error.message))) break;
      const delay = retryDelay(attempt);
      console.warn(`${label} failed on attempt ${attempt}/6; retrying in ${Math.ceil(delay / 1000)}s: ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function getText(url: string): Promise<string> { return (await fetchWithRetry(url, 'Common Crawl index list')).text(); }

async function* jsonLines(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  while (true) {
    const { value, done } = await reader.read();
    pending += decoder.decode(value, { stream: !done });
    const lines = pending.split('\n'); pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) yield line;
    if (done) break;
  }
  if (pending.trim()) yield pending;
}

function argumentsFrom(argv: string[]) {
  const values = new Map(argv.filter((arg) => arg.startsWith('--')).map((arg) => {
    const [key, ...rest] = arg.slice(2).split('='); return [key, rest.join('=')];
  }));
  const selected = (values.get('providers') || providers.join(',')).split(',').map((value) => value.trim().toLowerCase()).filter((value): value is Provider => providers.includes(value as Provider));
  if (!selected.length) throw new Error(`Select providers with --providers=${providers.slice(0, 3).join(',')},...`);
  const pageSizeInput = values.get('page-size') ?? '1';
  const pageSize = Number(pageSizeInput);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('--page-size must be a positive integer.');
  const source = values.get('source') || 'commoncrawl';
  if (source !== 'commoncrawl' && source !== 'internet-archive') throw new Error('--source must be commoncrawl or internet-archive.');
  return { selected: [...new Set(selected)], outputPrefix: path.resolve(values.get('output') || 'ats-boards.jsonl'), overwrite: values.has('overwrite'), pageSize, source };
}

function providerOutputPath(prefix: string, provider: Provider) {
  const parsed = path.parse(prefix);
  return path.join(parsed.dir, `${parsed.name}-${provider}${parsed.ext || '.jsonl'}`);
}

type Snapshot = { id: string; endpoint: string };
type Checkpoint = { endpoint: string; snapshots?: Snapshot[]; selected: Provider[]; pageSize?: number; source?: string; completedDomains: string[]; failedDomains?: string[]; current?: { snapshotId?: string; provider: Provider; domain: string; nextPage: number; lastPageHash?: string }; scannedRows: number };

async function saveCheckpoint(file: string, checkpoint: Checkpoint) {
  const temp = `${file}.tmp`;
  await writeFile(temp, JSON.stringify(checkpoint));
  await rename(temp, file);
}

async function pageLinesWithRetry(url: string, label: string) {
  const response = await fetchWithRetry(url, label);
  const lines: string[] = [];
  for await (const line of jsonLines(response)) lines.push(line);
  return lines;
}

function isPageExhaustion(error: unknown, requestedPage: number) {
  if (!(error instanceof Error)) return false;
  const match = error.message.match(/HTTP 400:.*?"message"\s*:\s*"Page (\d+) invalid: First Page is 0, Last Page is (\d+)"/s);
  return Boolean(match && Number(match[1]) === requestedPage && requestedPage === Number(match[2]) + 1);
}

async function exportProvider(provider: Provider, output: string, overwrite: boolean, pageSize: number, source: string) {
  const selected = [provider];
  const checkpointFile = `${output}.checkpoint.json`;
  const found = new Map<string, Board>();
  const rejectedSamples: string[] = [];
  const loadSnapshots = async (): Promise<Snapshot[]> => {
    if (source === 'internet-archive') return [{ id: 'INTERNET-ARCHIVE', endpoint: 'https://web.archive.org/cdx/search/cdx' }];
    const collections = JSON.parse(await getText('https://index.commoncrawl.org/collinfo.json')) as Array<{ id?: string; 'cdx-api'?: string }>;
    const snapshots = collections.filter((item): item is { id: string; 'cdx-api': string } => Boolean(item.id?.startsWith('CC-MAIN-') && item['cdx-api']))
      .map((item) => ({ id: item.id, endpoint: item['cdx-api'] }));
    const selectedSnapshots = snapshots;
    if (!selectedSnapshots.length) throw new Error('Common Crawl did not return any URL index API endpoints.');
    return selectedSnapshots;
  };
  let checkpoint: Checkpoint;
  if (overwrite) {
    await rm(checkpointFile, { force: true });
    await rm(output, { force: true });
  }
  try {
    checkpoint = JSON.parse(await readFile(checkpointFile, 'utf8')) as Checkpoint;
    if (checkpoint.selected.length !== 1 || checkpoint.selected[0] !== provider) throw new Error(`Checkpoint for ${output} belongs to ${checkpoint.selected.join(', ')}; keeping its files unchanged.`);
    if (checkpoint.source && checkpoint.source !== source) throw new Error(`Checkpoint for ${output} uses --source=${checkpoint.source}; rerun with that source or pass --overwrite to start fresh.`);
    if (checkpoint.pageSize !== undefined && checkpoint.pageSize !== pageSize) throw new Error(`Checkpoint for ${output} uses --page-size=${checkpoint.pageSize}; rerun with that value or pass --overwrite to start fresh.`);
    checkpoint.pageSize = pageSize; checkpoint.source = source;
    if (!checkpoint.snapshots?.length) {
      const snapshots = await loadSnapshots();
      const priorSnapshotId = checkpoint.endpoint.match(/(CC-MAIN-[\w-]+)-index/)?.[1] ?? snapshots[0].id;
      checkpoint.snapshots = snapshots;
      checkpoint.completedDomains = checkpoint.completedDomains.map((key) => `${priorSnapshotId}|${key}`);
      if (checkpoint.current) checkpoint.current.snapshotId ??= priorSnapshotId;
      await saveCheckpoint(checkpointFile, checkpoint);
    }
    checkpoint.failedDomains ??= [];
    try {
      const existingLines = (await readFile(output, 'utf8')).split(/\r?\n/);
      for (const line of existingLines) {
        if (!line.trim()) continue;
        const board = JSON.parse(line) as Board;
        if (board.provider === provider && board.board_identifier) found.set(`${board.provider}:${board.board_identifier.toLowerCase()}`, board);
      }
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    console.log(`Resuming ${found.size} boards across ${checkpoint.snapshots.length} Common Crawl snapshot(s)`);
  } catch (error) {
    if (error instanceof Error && !('code' in error && error.code === 'ENOENT')) throw error;
    try {
      await access(output);
      // Continue scanning and append newly discovered, deduplicated boards.
    } catch (outputError) {
      if (outputError instanceof Error && !('code' in outputError && outputError.code === 'ENOENT')) throw outputError;
    }
    const snapshots = await loadSnapshots();
    checkpoint = { endpoint: snapshots[0].endpoint, snapshots, selected, pageSize, source, completedDomains: [], failedDomains: [], scannedRows: 0 };
    await saveCheckpoint(checkpointFile, checkpoint);
  }
  const writer = createWriteStream(output, { encoding: 'utf8', flags: 'a' });
  await once(writer, 'open');
  try {
    console.log(source === 'commoncrawl'
      ? `Scanning ${checkpoint.snapshots!.length} Common Crawl snapshot(s), newest ${checkpoint.snapshots![0].id}, oldest ${checkpoint.snapshots!.at(-1)!.id}`
      : 'Scanning the Internet Archive CDX index');
    for (const provider of selected) {
      for (const snapshot of checkpoint.snapshots!) for (const domain of domains[provider]) {
        const domainKey = `${snapshot.id}|${provider}|${domain}`;
        checkpoint.endpoint = snapshot.endpoint;
        if (checkpoint.completedDomains.includes(domainKey)) { console.log(`Already exhausted ${snapshot.id} · ${provider} · ${domain}; skipping`); continue; }
        checkpoint.failedDomains = checkpoint.failedDomains!.filter((failed) => failed !== domainKey);
        const resume = checkpoint.current?.snapshotId === snapshot.id && checkpoint.current.provider === provider && checkpoint.current.domain === domain ? checkpoint.current : undefined;
        let page = resume?.nextPage ?? 0;
        let priorPageHash = resume?.lastPageHash ?? '';
        checkpoint.current = { snapshotId: snapshot.id, provider, domain, nextPage: page, lastPageHash: priorPageHash || undefined };
        await saveCheckpoint(checkpointFile, checkpoint);
        console.log(`Scanning ${snapshot.id} · ${provider} · ${domain}`);
        let deferred = false;
        while (page < 20_000) {
          const query = new URLSearchParams({ url: domain, matchType: 'domain', output: 'json', pageSize: String(pageSize), page: String(page) });
          query.set('fl', source === 'commoncrawl' ? 'url' : 'original');
          const label = `${source} ${snapshot.id} ${provider}/${domain} page ${page}`;
          let pageLines: string[];
          try {
            if (source === 'commoncrawl') pageLines = await pageLinesWithRetry(`${snapshot.endpoint}?${query}`, label);
            else {
              const response = await fetchWithRetry(`${snapshot.endpoint}?${query}`, label);
              const rows = JSON.parse(await response.text()) as unknown[];
              pageLines = (Array.isArray(rows) ? rows : []).slice(1).flatMap((row) => Array.isArray(row) && typeof row[0] === 'string' ? [JSON.stringify({ url: row[0] })] : []);
            }
          }
          catch (error) {
            if (!isPageExhaustion(error, page)) {
              checkpoint.failedDomains!.push(domainKey); checkpoint.current = undefined; deferred = true;
              console.warn(`Deferring ${snapshot.id} · ${provider} · ${domain} after page ${page} failed: ${error instanceof Error ? error.message : String(error)}`);
              await saveCheckpoint(checkpointFile, checkpoint);
              break;
            }
            pageLines = [];
          }
          if (!pageLines.length) {
            // A single empty 200 response is not enough evidence that pagination
            // ended: retry this exact page twice before treating it as EOF.
            for (let confirmation = 1; confirmation <= 2 && !pageLines.length; confirmation += 1) {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
              try {
                pageLines = await pageLinesWithRetry(`${snapshot.endpoint}?${query}`, `${label} confirmation ${confirmation}/2`);
              } catch (error) {
                if (!isPageExhaustion(error, page)) {
                  checkpoint.failedDomains!.push(domainKey); checkpoint.current = undefined; deferred = true;
                  console.warn(`Deferring ${snapshot.id} · ${provider} · ${domain} while confirming page ${page}: ${error instanceof Error ? error.message : String(error)}`);
                  await saveCheckpoint(checkpointFile, checkpoint);
                  break;
                }
                pageLines = [];
              }
              if (deferred) break;
            }
            if (deferred) break;
            if (!pageLines.length) {
              console.log(`${source} index exhaustion confirmed for ${snapshot.id} · ${provider} · ${domain} after ${page} page(s)`);
              checkpoint.completedDomains.push(domainKey); checkpoint.current = undefined;
              await saveCheckpoint(checkpointFile, checkpoint);
              break;
            }
          }
          const pageHash = pageLines.join('\n');
          if (pageHash === priorPageHash) throw new Error(`Common Crawl repeated page ${page}; stopping rather than exporting a partial scan.`);
          priorPageHash = pageHash;
          let added = 0;
          for (const line of pageLines) {
            checkpoint.scannedRows += 1;
            let url = '';
            try { url = (JSON.parse(line) as { url?: string }).url ?? ''; } catch { if (rejectedSamples.length < 8) rejectedSamples.push(`Unparseable index row: ${line.slice(0, 240)}`); continue; }
            const board = url ? boardFromUrl(url) : null;
            if (!board || board.provider !== provider) {
              if (url && rejectedSamples.length < 8) rejectedSamples.push(url);
              continue;
            }
            const key = `${board.provider}:${board.board_identifier.toLowerCase()}`;
            if (!found.has(key)) {
              found.set(key, board); added += 1;
              if (!writer.write(`${JSON.stringify(board)}\n`)) await once(writer, 'drain');
            }
          }
          console.log(`Page ${page + 1}: ${pageLines.length} index rows, ${added} new boards, ${found.size} unique total`);
          if (found.size === 0 && rejectedSamples.length) console.log(`No ${provider} boards recognized yet; sample index URLs: ${rejectedSamples.slice(-3).join(' | ')}`);
          page += 1;
          checkpoint.current = { snapshotId: snapshot.id, provider, domain, nextPage: page, lastPageHash: pageHash };
          await saveCheckpoint(checkpointFile, checkpoint);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          if (page === 20_000) throw new Error(`Reached the safety limit of 20,000 pages for ${domain}.`);
        }
        if (deferred) continue;
      }
    }
    if (checkpoint.failedDomains?.length) throw new Error(`Scanned available snapshots but ${checkpoint.failedDomains.length} snapshot/domain query(s) failed. Partial results and checkpoint are preserved; rerun to retry those entries.`);
    writer.end(); await once(writer, 'finish');
    if (checkpoint.scannedRows > 0 && found.size === 0) {
      throw new Error(`Scanned ${checkpoint.scannedRows} index rows for ${provider} but found no recognizable boards. Sample URLs: ${rejectedSamples.join(' | ') || '(none returned)'}`);
    }
    await rm(checkpointFile, { force: true });
    console.log(`Wrote ${found.size} unique ATS boards from ${checkpoint.scannedRows.toLocaleString()} index rows to ${output}`);
  } catch (error) {
    writer.end(); await once(writer, 'finish').catch(() => undefined);
    console.error(`Results already written to ${output}; checkpoint kept. Rerun the same command to resume from ${checkpoint.current?.provider ?? 'the next provider'} page ${checkpoint.current?.nextPage ?? 0}.`);
    throw error;
  }
}

async function main() {
  const { selected, outputPrefix, overwrite, pageSize, source } = argumentsFrom(process.argv.slice(2));
  console.log(`Each provider will be written to its own file based on ${outputPrefix}`);
  for (const provider of selected) await exportProvider(provider, providerOutputPath(outputPrefix, provider), overwrite, pageSize, source);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
