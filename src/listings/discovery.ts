import { pool, withTransaction } from '../db.js';
import { events } from '../pipeline-service.js';
import type { AtsProvider } from '../types.js';
import { fetchAtsBoard } from './ats.js';
import { resolveAtsBoardIdentity, resolveBambooHrBoardIdentity, resolveHtmlBoardIdentity, resolveManatalBoardIdentity, resolveWorkableBoardIdentity, resolveWorkdayBoardIdentity } from './identity.js';
import { ensureEmployerForBoard } from './employer-resolution.js';
import { trackTask } from '../metrics.js';

export type DiscoveryProvider = Extract<AtsProvider, 'greenhouse' | 'ashby' | 'lever' | 'workday' | 'workable' | 'jazzhr' | 'successfactors' | 'bamboohr' | 'zoho_recruit' | 'manatal'>;
type UploadCandidate = { provider: DiscoveryProvider; identifier: string; boardUrl: string; employerName: string; sourceUrl: string };

const providers: DiscoveryProvider[] = ['greenhouse', 'ashby', 'lever', 'workday', 'workable', 'jazzhr', 'successfactors', 'bamboohr', 'zoho_recruit', 'manatal'];
const domains: Record<DiscoveryProvider, string[]> = {
  greenhouse: ['boards.greenhouse.io', 'job-boards.greenhouse.io'], ashby: ['jobs.ashbyhq.com'], lever: ['jobs.lever.co'],
  workday: ['myworkdayjobs.com'], workable: ['apply.workable.com'], jazzhr: ['applytojob.com'],
  successfactors: ['successfactors.com', 'successfactors.eu'], bamboohr: ['bamboohr.com'], zoho_recruit: ['zohorecruit.com'], manatal: ['careers-page.com']
};
const junk = new Set(['_next', 'api', 'static', 'assets', 'meeting', 'b', 'favicon.ico', 'robots.txt', 'sitemap.xml', 'embed', 'css', 'js', 'images', 'img']);
const slugShape = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,100}$/;

function fallbackEmployerName(provider: DiscoveryProvider, identifier: string): string {
  if (provider !== 'workday') return identifier;
  const [, tenant, site] = identifier.split('|');
  const source = site && !/^external$/i.test(site) ? site : tenant || identifier;
  const name = source.replace(/[_-]?(careers?)$/i, '').replace(/[._-]+/g, ' ').trim();
  return name.replace(/\b\w/g, (character) => character.toUpperCase()).replace(/\bCc$/i, 'CC') || identifier;
}

export function extractAtsBoardFromUrl(value: string): (UploadCandidate & { source: string }) | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host.endsWith('.myworkdayjobs.com')) {
    const parts = url.pathname.split('/').filter(Boolean);
    const cxs = parts.indexOf('cxs');
    if (cxs >= 0 && parts[cxs + 1] && parts[cxs + 2]) {
      const tenant = parts[cxs + 1], site = parts[cxs + 2];
      return { provider: 'workday', identifier: `${host}|${tenant}|${site}`, boardUrl: value, employerName: '', sourceUrl: value, source: 'uploaded_file' };
    }
    const locale = parts.findIndex((part) => /^en[-_]\w+$/i.test(part));
    const tenant = host.slice(0, -'.myworkdayjobs.com'.length).split('.')[0];
    if (tenant && locale >= 0 && parts[locale + 1]) return { provider: 'workday', identifier: `${host}|${tenant}|${parts[locale + 1]}`, boardUrl: `${url.origin}/${parts[locale]}/${parts[locale + 1]}`, employerName: '', sourceUrl: value, source: 'uploaded_file' };
  }
  if (host.endsWith('.bamboohr.com')) return { provider: 'bamboohr', identifier: host.split('.')[0], boardUrl: `https://${host}/careers`, employerName: '', sourceUrl: value, source: 'uploaded_file' };
  if (host.endsWith('.applytojob.com')) return { provider: 'jazzhr', identifier: host, boardUrl: `https://${host}/apply`, employerName: '', sourceUrl: value, source: 'uploaded_file' };
  if (host.endsWith('.zohorecruit.com')) return { provider: 'zoho_recruit', identifier: host, boardUrl: `https://${host}/jobs/Careers`, employerName: '', sourceUrl: value, source: 'uploaded_file' };
  if (/^career\d+\.successfactors\.(?:com|eu)$/i.test(host) && (url.pathname.toLowerCase() === '/sfcareer/jobreqcareer' || url.pathname.toLowerCase() === '/career') && url.searchParams.get('career_ns')?.toLowerCase() === 'job_listing' && url.searchParams.has('company')) {
    const company = url.searchParams.get('company')!.trim();
    if (!/^[a-z0-9_-]{2,80}$/i.test(company)) return null;
    const listingUrl = new URL('/career', url.origin);
    listingUrl.searchParams.set('career_ns', 'job_listing'); listingUrl.searchParams.set('company', company); listingUrl.searchParams.set('navBarLevel', 'JOB_SEARCH');
    const site = url.searchParams.get('site')?.trim(), locale = url.searchParams.get('rcm_site_locale') || url.searchParams.get('lang');
    if (site) listingUrl.searchParams.set('site', site); if (locale) listingUrl.searchParams.set('rcm_site_locale', locale);
    return { provider: 'successfactors', identifier: listingUrl.toString(), boardUrl: listingUrl.toString(), employerName: company, sourceUrl: value, source: 'uploaded_file' };
  }
  if (host === 'apply.workable.com' && url.pathname.split('/').filter(Boolean)[0]) { const account = url.pathname.split('/').filter(Boolean)[0]; return { provider: 'workable', identifier: account, boardUrl: `https://apply.workable.com/${account}`, employerName: '', sourceUrl: value, source: 'uploaded_file' }; }
  if (host === 'careers-page.com' && url.pathname.split('/').filter(Boolean)[0]) { const slug = url.pathname.split('/').filter(Boolean)[0]; return { provider: 'manatal', identifier: slug, boardUrl: `https://careers-page.com/${slug}`, employerName: '', sourceUrl: value, source: 'uploaded_file' }; }
  const provider = Object.entries(domains).find(([, hosts]) => hosts.some((domain) => host === domain || host.endsWith(`.${domain}`)))?.[0] as DiscoveryProvider | undefined;
  if (!provider || provider === 'successfactors') return null;
  const identifier = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] ?? '').trim();
  if (!identifier || !slugShape.test(identifier) || junk.has(identifier.toLowerCase()) || (provider === 'ashby' && identifier.toLowerCase().startsWith('root.'))) return null;
  const boardUrl = `https://${host}/${encodeURIComponent(identifier)}`;
  return { provider, identifier, boardUrl, employerName: '', sourceUrl: value, source: 'uploaded_file' };
}

export function extractAtsBoardsFromText(text: string) {
  const seen = new Set<string>(); const found: ReturnType<typeof extractAtsBoardFromUrl>[] = [];
  for (const match of text.match(/https?:\/\/[^\s<>'")]+/gi) ?? []) {
    const candidate = extractAtsBoardFromUrl(match.replace(/[),.;!?]+$/, '')); if (!candidate) continue;
    const key = `${candidate.provider}:${candidate.identifier.toLowerCase()}`;
    if (!seen.has(key)) { seen.add(key); found.push(candidate); }
  }
  return found.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
}

export async function consumeJsonArrayRows(chunk: string, state: { depth: number; inString: boolean; escaped: boolean; row?: string }, onRow: (row: unknown[]) => Promise<void>) {
  let segmentStart = 0;
  for (let index = 0; index < chunk.length; index += 1) {
    const character = chunk[index];
    if (!state.row) { if (character === '[') { state.depth += 1; if (state.depth === 2) { state.row = '['; segmentStart = index + 1; } } continue; }
    if (state.inString) { if (state.escaped) state.escaped = false; else if (character === '\\') state.escaped = true; else if (character === '"') state.inString = false; continue; }
    if (character === '"') state.inString = true;
    else if (character === '[' || character === '{') state.depth += 1;
    else if (character === ']' || character === '}') {
      state.depth -= 1;
      if (state.depth === 1) {
        state.row += chunk.slice(segmentStart, index + 1);
        const row = JSON.parse(state.row) as unknown;
        state.row = undefined; segmentStart = index + 1;
        if (Array.isArray(row)) await onRow(row);
      }
    } else if (character === ',' && state.depth === 2) {
      state.row += chunk.slice(segmentStart, index); const row = JSON.parse(state.row) as unknown;
      state.row = undefined; segmentStart = index + 1;
      if (Array.isArray(row)) await onRow(row);
    }
  }
  if (state.row) state.row += chunk.slice(segmentStart);
}

function normalizeUploadRow(value: unknown): UploadCandidate | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const providerValue = String(row.provider ?? '').trim().toLowerCase() as DiscoveryProvider;
  const identifier = String(row.board_identifier ?? row.boardIdentifier ?? row.identifier ?? '').trim();
  const boardUrlInput = String(row.board_url ?? row.boardUrl ?? row.url ?? '').trim();
  const sourceUrl = String(row.source_url ?? row.sourceUrl ?? '').trim();
  const parsed = extractAtsBoardFromUrl(boardUrlInput || sourceUrl);
  const provider = providers.includes(providerValue) ? providerValue : parsed?.provider;
  if (!provider) return null;
  const resolvedIdentifier = identifier || (parsed?.provider === provider ? parsed.identifier : '');
  if (!resolvedIdentifier || resolvedIdentifier.length > 300) return null;
  const boardUrl = boardUrlInput || (parsed?.provider === provider ? parsed.boardUrl : '');
  if (!boardUrl || !/^https:\/\//i.test(boardUrl)) return null;
  const suppliedName = String(row.employer_name ?? row.employerName ?? '').trim().slice(0, 300);
  const employerName = !suppliedName || suppliedName === resolvedIdentifier ? fallbackEmployerName(provider, resolvedIdentifier) : suppliedName;
  return { provider, identifier: resolvedIdentifier, boardUrl, employerName, sourceUrl: sourceUrl || boardUrl };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = []; let field = ''; let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"' && quoted && line[i + 1] === '"') { field += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { fields.push(field.trim()); field = ''; }
    else field += char;
  }
  fields.push(field.trim()); return fields;
}

export function parseBoardUpload(contents: string, filename = ''): UploadCandidate[] {
  const trimmed = contents.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new Error('The uploaded file is empty.');
  let rawRows: unknown[];
  if (/^https?:\/\//i.test(trimmed) && !/[\r\n,]/.test(trimmed)) rawRows = [{ url: trimmed }];
  else if (/^https?:\/\//i.test(trimmed) && !trimmed.includes(',')) rawRows = trimmed.split(/\r?\n/).filter(Boolean).map((url) => ({ url }));
  else if (filename.toLowerCase().endsWith('.csv') || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
    const headers = parseCsvLine(lines.shift() ?? '').map((header) => header.toLowerCase().replace(/[\s-]+/g, '_'));
    rawRows = lines.map((line) => Object.fromEntries(parseCsvLine(line).map((value, index) => [headers[index] ?? '', value])));
  } else if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) rawRows = parsed;
    else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { boards?: unknown[] }).boards)) rawRows = (parsed as { boards: unknown[] }).boards;
    else throw new Error('JSON upload must contain an array of board records or an object with a boards array.');
  } else if (filename.toLowerCase().endsWith('.jsonl') || filename.toLowerCase().endsWith('.ndjson')) {
    rawRows = trimmed.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  } else {
    try { rawRows = [JSON.parse(trimmed)]; }
    catch { rawRows = trimmed.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line)); }
    if (rawRows.length === 1 && rawRows[0] && !Array.isArray(rawRows[0]) && typeof rawRows[0] === 'object' && !('provider' in (rawRows[0] as object))) {
      throw new Error('JSON upload must be a board record, an array, or JSONL.');
    }
  }
  const candidates = new Map<string, UploadCandidate>();
  for (const row of rawRows) {
    const candidate = normalizeUploadRow(row);
    if (candidate) candidates.set(`${candidate.provider}:${candidate.identifier.toLowerCase()}`, candidate);
  }
  if (!candidates.size) throw new Error('No valid board records found. Include provider and board_identifier plus board_url, or a recognized ATS board URL.');
  return [...candidates.values()];
}

async function importCandidate(row: { id: string; provider: DiscoveryProvider; board_identifier: string; board_url: string; employer_name: string; discovery_source: string }) {
  const provider = row.provider;
  const identity = ['greenhouse', 'ashby', 'lever'].includes(provider)
    ? await resolveAtsBoardIdentity(provider as 'greenhouse' | 'ashby' | 'lever', row.board_identifier, [], row.employer_name)
    : provider === 'workday' ? await resolveWorkdayBoardIdentity(row.board_identifier, [], row.employer_name)
      : provider === 'bamboohr' ? await resolveBambooHrBoardIdentity(row.board_identifier, [], row.employer_name)
      : provider === 'manatal' ? await resolveManatalBoardIdentity(row.board_identifier, [], row.employer_name)
      : provider === 'workable' ? await resolveWorkableBoardIdentity(row.board_identifier, [], row.employer_name)
      : provider === 'jazzhr' ? await resolveHtmlBoardIdentity(provider, `https://${row.board_identifier}/apply`, [], row.employer_name)
      : provider === 'zoho_recruit' ? await resolveHtmlBoardIdentity(provider, `https://${row.board_identifier}/jobs/Careers`, [], row.employer_name)
      : provider === 'successfactors' ? await resolveHtmlBoardIdentity(provider, row.board_identifier, [], row.employer_name)
      : { name: row.employer_name, confidence: 'low' as const, sources: [], evidence: {} };
  await withTransaction(async (client) => {
    const existing = await client.query('SELECT id, employer_id FROM job_boards WHERE provider=$1 AND board_identifier=$2', [row.provider, row.board_identifier]);
    const employerId = await ensureEmployerForBoard(client, { currentEmployerId: existing.rows[0]?.employer_id ?? null, provider, boardIdentifier: row.board_identifier, identity, provisionalName: row.employer_name || row.board_identifier });
    const board = await client.query(`INSERT INTO job_boards (employer_id, provider, board_identifier, board_url, discovery_source) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (provider, board_identifier) DO UPDATE SET employer_id=$1, board_url=EXCLUDED.board_url, discovery_source=EXCLUDED.discovery_source, updated_at=now() RETURNING id`, [employerId, row.provider, row.board_identifier, row.board_url, `discovery:${row.discovery_source}`]);
    await client.query(`UPDATE listing_discovery_candidates SET status='imported', imported_board_id=$2, updated_at=now() WHERE id=$1`, [row.id, board.rows[0].id]);
  });
}

export async function validateCandidate(row: { id: string; provider: DiscoveryProvider; board_identifier: string; board_url: string; employer_name: string; discovery_source: string }) {
  let status = 200; let errorMessage: string | null = null;
  try { await fetchAtsBoard(row.provider, row.board_identifier); }
  catch (error) { errorMessage = error instanceof Error ? error.message : String(error); status = Number(errorMessage.match(/HTTP (\d{3})/)?.[1] ?? 0); }
  const valid = status >= 200 && status < 300;
  const authenticationRequired = status === 401 || status === 403;
  const rejected = !valid;
  if (!valid) {
    const reason = authenticationRequired ? 'authentication required' : status >= 300 && status < 400 ? 'redirected' : status === 404 ? 'board unavailable' : 'validation failed';
    console.warn(`[worker] Could not validate ATS board; skipping this board and continuing (${row.provider}/${row.board_identifier}; HTTP ${status}; not retrying (${reason})): ${(errorMessage || 'Board returned no successful response').slice(0, 300)}`);
  }
  await pool.query(`UPDATE listing_discovery_candidates SET validation_attempts=validation_attempts+1, last_validation_at=now(), last_validation_status=$2,
    status=CASE WHEN $2 BETWEEN 200 AND 299 THEN 'validated' ELSE 'rejected' END,
    next_validation_at=now(), last_error=CASE WHEN $2 BETWEEN 200 AND 299 THEN NULL ELSE $3 END, updated_at=now() WHERE id=$1`, [row.id, status, rejected ? errorMessage ?? `HTTP ${status}` : null]);
  if (valid) {
    try { await importCandidate(row); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await pool.query(`UPDATE listing_discovery_candidates SET status='rejected', next_validation_at=now(), last_error=$2, updated_at=now() WHERE id=$1`, [row.id, message]);
      throw error;
    }
  }
}

export async function createUploadedDiscoveryJob(candidates: UploadCandidate[], filename: string) {
  const providerList = [...new Set(candidates.map((candidate) => candidate.provider))];
  return withTransaction(async (client) => {
    const inserted = await client.query(`INSERT INTO listing_discovery_jobs (mode, providers, cursor) VALUES ('full',$1,$2) RETURNING *`, [JSON.stringify(providerList), JSON.stringify({ phase: 'starting', source: 'uploaded_file', filename })]);
    const job = inserted.rows[0];
    for (let offset = 0; offset < candidates.length; offset += 500) {
      const batch = candidates.slice(offset, offset + 500);
      const values = batch.flatMap((candidate) => [candidate.provider, candidate.identifier, candidate.boardUrl, candidate.employerName, JSON.stringify({ filename }), candidate.sourceUrl, job.id]);
      const tuples = batch.map((_, index) => {
        const first = index * 7 + 1;
        return `($${first},$${first + 1},$${first + 2},$${first + 3},'uploaded_file','candidate',$${first + 4},$${first + 5},$${first + 6},now())`;
      });
      await client.query(`INSERT INTO listing_discovery_candidates (provider, board_identifier, board_url, employer_name, discovery_source, status, metadata, source_url, discovery_job_id, next_validation_at)
        VALUES ${tuples.join(',')}
        ON CONFLICT (provider, board_identifier) DO UPDATE SET board_url=EXCLUDED.board_url,
          employer_name=CASE WHEN EXCLUDED.employer_name<>'' THEN EXCLUDED.employer_name ELSE listing_discovery_candidates.employer_name END,
          discovery_source='uploaded_file', source_url=EXCLUDED.source_url, metadata=listing_discovery_candidates.metadata || EXCLUDED.metadata,
          status=CASE WHEN listing_discovery_candidates.status IN ('imported','rejected') THEN listing_discovery_candidates.status ELSE 'candidate' END,
          next_validation_at=now(), discovery_job_id=EXCLUDED.discovery_job_id, last_error=NULL, updated_at=now()`, values);
    }
    await client.query('UPDATE listing_discovery_jobs SET candidates_seen=$2, updated_at=now() WHERE id=$1', [job.id, candidates.length]);
    return { ...job, candidates_seen: candidates.length };
  });
}

let discoveryRunning = false;
async function runDiscoveryCycle() {
  if (discoveryRunning) return; discoveryRunning = true;
  let activeJobId: string | undefined;
  try {
    const result = await pool.query(`UPDATE listing_discovery_jobs SET status='running', started_at=COALESCE(started_at,now()), updated_at=now()
      WHERE id=(SELECT id FROM listing_discovery_jobs WHERE status='queued'
        AND NOT (cursor->>'phase'='waiting_validation' AND NULLIF(cursor->>'nextValidationAt','')::timestamptz > now())
        ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
    const job = result.rows[0]; if (!job) return;
    activeJobId = job.id;
    const pending = await pool.query(`SELECT id, provider, board_identifier, board_url, employer_name, discovery_source FROM listing_discovery_candidates
      WHERE discovery_job_id=$1 AND status='candidate' AND next_validation_at <= now() ORDER BY created_at LIMIT 200`, [job.id]);
    let completed = 0;
    await pool.query(`UPDATE listing_discovery_jobs SET cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('phase','validating','validationProcessed',0,'validationTotal',$2::int), updated_at=now() WHERE id=$1`, [job.id, pending.rows.length]);
    let errors = 0;
    for (const row of pending.rows) {
      const current = await pool.query('SELECT status FROM listing_discovery_jobs WHERE id=$1', [job.id]);
      if (current.rows[0]?.status !== 'running') return;
      try { await validateCandidate(row); } catch (error) {
        errors += 1;
        console.error(`[worker] Could not validate ATS board; skipping this board and continuing (${row.provider}/${row.board_identifier}):`, error);
      }
      completed += 1;
      if (completed % 10 === 0 || completed === pending.rows.length) {
        const progressCounts = await pool.query(`SELECT count(*)::int AS seen, count(*) FILTER (WHERE status IN ('validated','imported'))::int AS validated, count(*) FILTER (WHERE status='imported')::int AS imported FROM listing_discovery_candidates WHERE discovery_job_id=$1`, [job.id]);
        await pool.query(`UPDATE listing_discovery_jobs SET candidates_seen=$2, candidates_validated=$3, boards_imported=$4,
          cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('phase','validating','validationProcessed',$5::int,'validationTotal',$6::int), updated_at=now()
          WHERE id=$1 AND status='running'`, [job.id, progressCounts.rows[0].seen, progressCounts.rows[0].validated, progressCounts.rows[0].imported, completed, pending.rows.length]);
      }
    }
    const remaining = await pool.query(`SELECT count(*)::int AS count, min(next_validation_at) AS next_at FROM listing_discovery_candidates WHERE discovery_job_id=$1 AND status='candidate'`, [job.id]);
    const counts = await pool.query(`SELECT count(*)::int AS seen, count(*) FILTER (WHERE status IN ('validated','imported'))::int AS validated, count(*) FILTER (WHERE status='imported')::int AS imported FROM listing_discovery_candidates WHERE discovery_job_id=$1`, [job.id]);
    const done = Number(remaining.rows[0].count) === 0;
    const phase = done ? 'completed' : 'waiting_validation';
    const updated = await pool.query(`UPDATE listing_discovery_jobs SET status=$2, finished_at=CASE WHEN $2='completed' THEN now() ELSE finished_at END,
      candidates_seen=$3, candidates_validated=$4, boards_imported=$5, error_count=error_count+$6,
      last_error=NULL, cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('phase',$7::text,'nextValidationAt',$8::timestamptz), updated_at=now() WHERE id=$1 AND status='running' RETURNING id`,
    [job.id, done ? 'completed' : 'queued', counts.rows[0].seen, counts.rows[0].validated, counts.rows[0].imported, errors, phase, remaining.rows[0].next_at]);
    if (updated.rows[0]) events.emit('listing-discovery', { jobId: job.id, status: done ? 'completed' : 'queued' });
  } catch (error) {
    console.error('listing discovery validation cycle failed:', error);
    if (activeJobId) {
      try {
        await pool.query(`UPDATE listing_discovery_jobs SET status='queued', last_error=$2,
          cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('phase','waiting_validation','nextValidationAt',now()+interval '1 minute'), updated_at=now()
          WHERE id=$1 AND status='running'`, [activeJobId, error instanceof Error ? error.message : String(error)]);
      } catch (requeueError) { console.error(`Unable to requeue discovery job ${activeJobId}:`, requeueError); }
    }
  }
  finally { discoveryRunning = false; }
}

export async function startListingDiscovery() {
  console.warn('[worker] ATS board upload validation enabled; no archive scraping; queue poll every 15000ms');
  const settled = await pool.query(`UPDATE listing_discovery_candidates SET status='rejected', next_validation_at=now(),
    last_error=COALESCE(last_error, 'Validation retries disabled'), updated_at=now()
    WHERE status='candidate' AND validation_attempts > 0`);
  if (settled.rowCount) console.warn(`[worker] ATS discovery: rejected ${settled.rowCount} previously attempted candidate(s); validation retries are disabled`);
  await pool.query(`UPDATE listing_discovery_jobs SET cursor=COALESCE(cursor,'{}'::jsonb) || jsonb_build_object('nextValidationAt',now()), updated_at=now()
    WHERE status='queued' AND cursor->>'phase'='waiting_validation'`);
  const recovered = await pool.query(`UPDATE listing_discovery_jobs
    SET status='queued', cursor=(COALESCE(cursor,'{}'::jsonb) - 'currentProvider' - 'retryAt') || '{"phase":"validating"}'::jsonb, updated_at=now()
    WHERE status='running' RETURNING id`);
  if (recovered.rowCount) console.warn(`[worker] ATS discovery: requeued ${recovered.rowCount} interrupted job(s) for validation only`);
  const run = () => void trackTask('listing_discovery', runDiscoveryCycle).catch((error) => console.error('listing discovery cycle failed', error));
  run();
  return setInterval(run, 15_000);
}

export async function getDiscoveryJobs(limit = 20) { return (await pool.query('SELECT * FROM listing_discovery_jobs ORDER BY created_at DESC LIMIT $1', [Math.min(100, Math.max(1, limit))])).rows; }
export async function cancelDiscoveryJob(jobId: string) {
  const result = await pool.query(`UPDATE listing_discovery_jobs SET status='paused', cursor=COALESCE(cursor,'{}'::jsonb) || '{"phase":"cancelled"}'::jsonb, updated_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING *`, [jobId]);
  if (result.rows[0]) events.emit('listing-discovery', { jobId, status: 'paused' });
  return result.rows[0] ?? null;
}
