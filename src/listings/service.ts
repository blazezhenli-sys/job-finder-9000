import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { adapterFor, normalizeCompensation } from './ats.js';
import { analyzeListing } from './pipeline.js';
import { classifyListing } from './classification.js';
import { getPreferences, pool, withTransaction } from '../db.js';
import { config } from '../config.js';
import type { JobBoard, NormalizedJobListing } from '../types.js';
import { events } from '../pipeline-service.js';
import { discoverCompanyWebsiteWithTinyfish, identityFromListings, normalizeCompanyDomain, normalizeCompanyName, resolveAtsBoardIdentity, resolveBambooHrBoardIdentity, resolveHtmlBoardIdentity, resolveManatalBoardIdentity, resolveWorkableBoardIdentity, resolveWorkdayBoardIdentity } from './identity.js';
import { searchCompanySocials } from './enrichment.js';
import { resolveExistingBoardEmployer } from './employer-resolution.js';
import { emailSourceKey, extractEmails } from './emails.js';
import { withInferredSeniority } from './seniority.js';
import { trackTask } from '../metrics.js';

let polling = false;
let pollingLinkedIn = false;

async function linkedinEmployerForListing(client: PoolClient, companyName: string): Promise<string | null> {
  const name = companyName.trim().replace(/\s+/g, ' ').slice(0, 300);
  if (normalizeCompanyName(name).length < 2) return null;
  const normalized = normalizeCompanyName(name);
  const candidates = await client.query(`SELECT id, name FROM employers`);
  const matches = candidates.rows.filter((row) => normalizeCompanyName(String(row.name)) === normalized);
  if (matches.length === 1) return matches[0].id as string;
  const result = await client.query(`INSERT INTO employers (name, website, identity_name_source, identity_domain_source, identity_evidence, identity_confidence)
    VALUES ($1,'','linkedin_job','legacy','{}'::jsonb,'low')
    ON CONFLICT (name, website) DO UPDATE SET updated_at=now() RETURNING id`, [name]);
  return result.rows[0]?.id as string ?? null;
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

async function boardRows(linkedInOnly: boolean): Promise<JobBoard[]> {
  const providerFilter = linkedInOnly ? "AND b.provider='linkedin'" : "AND b.provider <> 'linkedin'";
  const result = await pool.query(`SELECT b.*, e.name AS employer_name, e.website AS company_website,
      e.identity_domain, e.identity_name_source, e.identity_domain_source, e.identity_last_observed_at,
      CEIL(COALESCE($1::bigint, COALESCE(s.polling_interval_seconds, b.polling_interval_seconds)::bigint * 1000) / 1000.0) AS effective_polling_interval_seconds
    FROM job_boards b JOIN employers e ON e.id = b.employer_id
    LEFT JOIN linkedin_job_searches s ON s.board_id = b.id
    WHERE b.status = 'active'
    ${providerFilter}
    AND ((COALESCE(b.last_attempted_poll, b.last_successful_poll) IS NULL OR COALESCE(b.last_attempted_poll, b.last_successful_poll) + (COALESCE($1::bigint, COALESCE(s.polling_interval_seconds, b.polling_interval_seconds)::bigint * 1000) * CASE WHEN (SELECT o.listings_seen FROM listing_board_observations o WHERE o.board_id=b.id ORDER BY o.observed_at DESC LIMIT 1)=0 THEN 5 ELSE 1 END * interval '1 millisecond') <= now()) OR (b.resolution_next_attempt_at IS NOT NULL AND b.resolution_next_attempt_at <= now()))
    ORDER BY COALESCE(b.last_attempted_poll, b.last_successful_poll) NULLS FIRST, b.created_at`, [config.listingsBoardEligibilityIntervalMs]);
  return result.rows.map((row) => ({
    id: row.id, employerId: row.employer_id, employerName: row.employer_name, companyWebsite: row.company_website,
    identityDomain: row.identity_domain, identityNameSource: row.identity_name_source, identityDomainSource: row.identity_domain_source, identityLastObservedAt: row.identity_last_observed_at,
    resolutionNextAttemptAt: row.resolution_next_attempt_at,
    provider: row.provider, boardIdentifier: row.board_identifier, boardUrl: row.board_url, status: row.status, discoverySource: row.discovery_source,
    firstDiscoveredAt: row.first_discovered_at, initializedAt: row.initialized_at, lastSuccessfulPoll: row.last_successful_poll,
    lastAttemptedPoll: row.last_attempted_poll, lastNewListingDiscovered: row.last_new_listing_discovered,
    pollingIntervalSeconds: Number(row.effective_polling_interval_seconds), consecutiveFailureCount: Number(row.consecutive_failure_count), lastError: row.last_error
  }));
}

function identityNeedsRefresh(board: JobBoard): boolean {
  if (board.provider === 'remotive' || board.provider === 'adzuna' || board.provider === 'linkedin') return false;
  if (board.identityDomain && normalizeCompanyDomain(board.identityDomain)) return false;
  // A stored vendor/ATS host is not a usable company identity. Re-resolve it
  // immediately instead of waiting for the normal seven-day refresh window.
  if (board.identityDomain && !normalizeCompanyDomain(board.identityDomain)) return true;
  if (board.companyWebsite && !normalizeCompanyDomain(board.companyWebsite)) return true;
  if (!board.identityLastObservedAt) return true;
  return new Date(board.identityLastObservedAt).getTime() < Date.now() - 7 * 86_400_000;
}

async function ensureAggregatorBoards() {
  const sources: Array<{ provider: 'remotive' | 'adzuna'; identifier: string; employer: string; url: string; interval: number }> = [
    { provider: 'remotive', identifier: 'remote-jobs', employer: 'Remotive', url: 'https://remotive.com/remote-jobs', interval: config.remotiveBoardPollIntervalSeconds }
  ];
  if (config.adzunaAppId && config.adzunaAppKey) for (const country of config.adzunaCountries) sources.push({ provider: 'adzuna', identifier: country, employer: `Adzuna (${country.toUpperCase()})`, url: `https://www.adzuna.com/${country}`, interval: config.adzunaBoardPollIntervalSeconds });
  for (const source of sources) {
    const employer = await pool.query(`INSERT INTO employers (name, website, identity_name_source, identity_domain_source) VALUES ($1,$2,'aggregator','aggregator') ON CONFLICT (name, website) DO UPDATE SET updated_at=now() RETURNING id`, [source.employer, source.url]);
    await pool.query(`INSERT INTO job_boards (employer_id, provider, board_identifier, board_url, discovery_source, polling_interval_seconds) VALUES ($1,$2,$3,$4,'aggregator-default',$5) ON CONFLICT (provider, board_identifier) DO UPDATE SET polling_interval_seconds=EXCLUDED.polling_interval_seconds, updated_at=now()`, [employer.rows[0].id, source.provider, source.identifier, source.url, source.interval]);
  }
}

function notificationEligible(analysis: ReturnType<typeof analyzeListing>, preferences: Awaited<ReturnType<typeof getPreferences>>) {
  return preferences.listingsNotificationsEnabled;
}

type PollTaskResult = { status: 'completed' | 'failed'; listingsSeen: number; newListings: number; error?: string };

async function finishPollTask(taskId: string, result: PollTaskResult) {
  await pool.query(`UPDATE listing_poll_tasks
    SET status=$2, completed_at=now(), listings_seen=$3, new_listings=$4, error=$5
    WHERE id=$1`, [taskId, result.status, result.listingsSeen, result.newListings, result.error ?? null]);
  events.emit('listing-task', { taskId, ...result });
}

async function queuePollTasks(boards: JobBoard[]): Promise<Array<{ board: JobBoard; taskId: string }>> {
  if (!boards.length) return [];
  const boardById = new Map(boards.map((board) => [board.id, board]));
  const result = await pool.query(`INSERT INTO listing_poll_tasks (board_id, status)
    SELECT board_id, 'queued' FROM unnest($1::uuid[]) AS due(board_id)
    ON CONFLICT DO NOTHING RETURNING id, board_id`, [boards.map((board) => board.id)]);
  return result.rows.flatMap((row) => {
    const board = boardById.get(row.board_id as string);
    return board ? [{ board, taskId: row.id as string }] : [];
  });
}

async function markFailure(board: JobBoard, error: unknown): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  // Archive-derived boards are useful discovery candidates, but a repeated
  // provider 404 means the board no longer belongs in the active poll pool.
  // Keep the first failures visible and only retire after three consecutive
  // 404s; any successful poll resets the counter and keeps the board active.
  const retireAfter404 = board.discoverySource.startsWith('discovery:') && /ATS request returned HTTP 404\b/.test(message);
  await pool.query(`UPDATE job_boards
    SET status=CASE WHEN $3 AND consecutive_failure_count + 1 >= 3 THEN 'disabled' ELSE status END,
        last_attempted_poll=now(), consecutive_failure_count=consecutive_failure_count+1,
        last_error=$2, updated_at=now()
    WHERE id=$1`, [board.id, message, retireAfter404]);
  events.emit('listing-health', { boardId: board.id, provider: board.provider, error: message });
  return message;
}

async function recordListingEvent(client: PoolClient, listingId: string, boardId: string, eventType: string, observedAt: Date, sourceUpdatedAt: Date | null | undefined, previousValue: unknown, currentValue: unknown) {
  await client.query(`INSERT INTO listing_events (listing_id, board_id, event_type, observed_at, source_updated_at, previous_value, current_value)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [listingId, boardId, eventType, observedAt, sourceUpdatedAt ?? null, JSON.stringify(previousValue ?? {}), JSON.stringify(currentValue ?? {})]);
}

function descriptionHash(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

type EmailEmployerCandidate = { id: string; name: string; website: string; verified_domain: string; identity_domain: string };

function employerDomain(row: EmailEmployerCandidate): string {
  return normalizeCompanyDomain(row.identity_domain) || normalizeCompanyDomain(row.verified_domain) || normalizeCompanyDomain(row.website);
}

function resolveListingEmailEmployer(board: JobBoard, listing: NormalizedJobListing, candidates: EmailEmployerCandidate[]): string | null {
  if (board.provider !== 'remotive' && board.provider !== 'adzuna') return board.employerId;
  const identity = identityFromListings([listing]);
  const domain = identity.domain ? normalizeCompanyDomain(identity.domain) : '';
  if (domain) {
    const matches = candidates.filter((candidate) => employerDomain(candidate) === domain);
    if (matches.length === 1) return matches[0].id;
  }
  const name = listing.companyName ? normalizeCompanyName(listing.companyName) : '';
  if (name) {
    const matches = candidates.filter((candidate) => normalizeCompanyName(candidate.name) === name);
    if (matches.length === 1) return matches[0].id;
  }
  return null;
}

async function reconcileListingEmails(client: PoolClient, listingId: string, emails: ReturnType<typeof extractEmails>, employerId: string | null) {
  for (const email of emails) {
    const key = emailSourceKey(`listing:${listingId}`, email.email, '');
    await client.query(`INSERT INTO job_listing_emails (listing_id, email, category, source_url, source_key)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (source_key) DO UPDATE SET category=EXCLUDED.category, source_url=EXCLUDED.source_url, is_active=true, last_seen_at=now(), updated_at=now()`, [listingId, email.email, email.category, email.sourceUrl, key]);
    if (!employerId) continue;
    const canonical = await client.query(`INSERT INTO company_emails (employer_id, email, category) VALUES ($1,$2,$3)
      ON CONFLICT (employer_id, email) DO UPDATE SET category=EXCLUDED.category, is_active=true, last_seen_at=now(), updated_at=now() RETURNING id`, [employerId, email.email, email.category]);
    await client.query(`INSERT INTO company_email_sources (company_email_id, listing_id, source_type, source_url, source_key, evidence)
      VALUES ($1,$2,'job_listing',$3,$4,$5)
      ON CONFLICT (source_key) DO UPDATE SET source_url=EXCLUDED.source_url, evidence=EXCLUDED.evidence, is_active=true, last_seen_at=now(), updated_at=now()`, [canonical.rows[0].id, listingId, email.sourceUrl, key, email.evidence]);
  }
  await client.query(`UPDATE job_listing_emails SET is_active=false, updated_at=now() WHERE listing_id=$1`, [listingId]);
  for (const email of emails) await client.query(`UPDATE job_listing_emails SET is_active=true, last_seen_at=now(), updated_at=now() WHERE source_key=$1`, [emailSourceKey(`listing:${listingId}`, email.email, '')]);
  await client.query(`UPDATE company_email_sources SET is_active=false, updated_at=now() WHERE listing_id=$1 AND source_type='job_listing'`, [listingId]);
  if (employerId) {
    for (const email of emails) await client.query(`UPDATE company_email_sources SET is_active=true, last_seen_at=now(), updated_at=now() WHERE source_key=$1`, [emailSourceKey(`listing:${listingId}`, email.email, '')]);
  }
  await client.query(`UPDATE company_emails AS e SET is_active=EXISTS (SELECT 1 FROM company_email_sources s WHERE s.company_email_id=e.id AND s.is_active)
    WHERE e.id IN (SELECT company_email_id FROM company_email_sources WHERE listing_id=$1)`, [listingId]);
}

async function processBoard(board: JobBoard, preferences: Awaited<ReturnType<typeof getPreferences>>, taskId: string): Promise<PollTaskResult> {
  await pool.query(`UPDATE listing_poll_tasks SET status='running', started_at=now() WHERE id=$1`, [taskId]);
  events.emit('listing-task', { taskId, status: 'running', boardId: board.id, provider: board.provider, boardIdentifier: board.boardIdentifier });
  const adapter = adapterFor(board.provider);
  await pool.query('UPDATE job_boards SET last_attempted_poll=now(), updated_at=now() WHERE id=$1', [board.id]);
  let listings: NormalizedJobListing[];
  try { listings = (await adapter.fetch(board)).map(withInferredSeniority); }
  catch (error) {
    const message = await markFailure(board, error);
    const result = { status: 'failed' as const, listingsSeen: 0, newListings: 0, error: message };
    await finishPollTask(taskId, result);
    return result;
  }
  const uniqueListings = new Map<string, NormalizedJobListing>();
  for (const listing of listings) uniqueListings.set(listing.providerJobId, listing);
  if (uniqueListings.size !== listings.length) {
    console.warn(`[worker] Listing poll ${board.provider}/${board.boardIdentifier}: removed ${listings.length - uniqueListings.size} duplicate provider listing(s)`);
    listings = [...uniqueListings.values()];
  }
  const resolveIdentity = identityNeedsRefresh(board);
  const socialDiscoveryDue = !['remotive', 'adzuna', 'linkedin'].includes(board.provider)
    && (!board.identityLastObservedAt || new Date(board.identityLastObservedAt).getTime() <= Date.now() - 7 * 86_400_000);
  const resolutionRetryDue = Boolean(board.resolutionNextAttemptAt && new Date(board.resolutionNextAttemptAt).getTime() <= Date.now());
  let resolutionRetryAt: Date | undefined;
  const resolutionAttempted = resolveIdentity || socialDiscoveryDue || resolutionRetryDue;
  if (resolutionAttempted) {
    let identity = resolveIdentity ? (['greenhouse', 'ashby', 'lever'].includes(board.provider)
      ? await resolveAtsBoardIdentity(board.provider as 'greenhouse' | 'ashby' | 'lever', board.boardIdentifier, listings, board.employerName)
      : board.provider === 'workday' ? await resolveWorkdayBoardIdentity(board.boardIdentifier, listings, board.employerName)
        : board.provider === 'bamboohr' ? await resolveBambooHrBoardIdentity(board.boardIdentifier, listings, board.employerName)
        : board.provider === 'manatal' ? await resolveManatalBoardIdentity(board.boardIdentifier, listings, board.employerName)
        : board.provider === 'workable' ? await resolveWorkableBoardIdentity(board.boardIdentifier, listings, board.employerName)
        : board.provider === 'jazzhr' ? await resolveHtmlBoardIdentity(board.provider, board.boardUrl || `https://${board.boardIdentifier}/apply`, listings, board.employerName)
        : board.provider === 'zoho_recruit' ? await resolveHtmlBoardIdentity(board.provider, board.boardUrl || `https://${board.boardIdentifier}/jobs/Careers`, listings, board.employerName)
        : board.provider === 'successfactors' ? await resolveHtmlBoardIdentity(board.provider, board.boardUrl || board.boardIdentifier, listings, board.employerName)
        : identityFromListings(listings)) : {
          name: board.employerName,
          ...(normalizeCompanyDomain(board.identityDomain || board.companyWebsite) ? { domain: normalizeCompanyDomain(board.identityDomain || board.companyWebsite) } : {}),
          confidence: 'unknown' as const, sources: [], evidence: {}
        };
    if (resolveIdentity) identity = await discoverCompanyWebsiteWithTinyfish(identity, board.employerName, board.boardIdentifier);
    const resolvedEmployerId = resolveIdentity
      ? await withTransaction(async (client) => resolveExistingBoardEmployer(client, {
          boardId: board.id, currentEmployerId: board.employerId, provider: board.provider,
          boardIdentifier: board.boardIdentifier, identity, provisionalName: board.employerName
        }))
      : board.employerId;
    const socialResult = await searchCompanySocials(identity.name || board.employerName, identity.domain || '');
    const socialIntervalMs = config.companyEnrichmentIntervalMs;
    if (socialResult.quotaRetryAt) {
      resolutionRetryAt = socialResult.quotaRetryAt;
      console.info(`[worker] Deferred identity/social discovery for ${board.provider}/${board.boardIdentifier} until TinyFish quota resets at ${resolutionRetryAt.toISOString()}`);
    } else if (!socialResult.error) {
      await withTransaction(async (client) => {
        for (const link of socialResult.links) await client.query(`INSERT INTO company_social_links (employer_id, platform, profile_url, source_url)
          VALUES ($1,$2,$3,$4)
          ON CONFLICT (employer_id, platform, profile_url) DO UPDATE SET last_seen_at=now(), is_active=true, source_url=EXCLUDED.source_url, updated_at=now()`, [resolvedEmployerId, link.platform, link.profileUrl, link.sourceUrl]);
        await client.query(`UPDATE employers SET social_enrichment_last_attempted_at=now(), social_enrichment_last_success_at=now(), social_enrichment_next_at=now() + ($2::text || ' milliseconds')::interval, social_enrichment_error=NULL, company_size_next_attempt_at=CASE WHEN EXISTS (SELECT 1 FROM company_social_links WHERE employer_id=$1 AND platform='linkedin' AND is_active) THEN now() ELSE company_size_next_attempt_at END, updated_at=now() WHERE id=$1`, [resolvedEmployerId, socialIntervalMs]);
      });
    } else {
      await pool.query(`UPDATE employers SET social_enrichment_last_attempted_at=now(), social_enrichment_next_at=now() + ($2::text || ' milliseconds')::interval, social_enrichment_error=$3, updated_at=now() WHERE id=$1`, [resolvedEmployerId, socialIntervalMs, socialResult.error]);
    }
  }
  const observedIds = listings.map((listing) => listing.providerJobId);
  const existing = await pool.query(`SELECT id, provider_job_id, first_observed_at, is_active, consecutive_missing_checks,
      title, location, remote_mode, employment_type, compensation_min, compensation_max, compensation_currency, compensation_period,
      job_category, engineering_specialties, technologies, location_signals,
      md5(description) AS description_hash
    FROM job_listings WHERE board_id=$1`, [board.id]);
  const existingIds = new Set(existing.rows.map((row) => row.provider_job_id as string));
  const emailEmployerCandidates: EmailEmployerCandidate[] = config.enableEmailExtraction && (board.provider === 'remotive' || board.provider === 'adzuna')
    ? (await pool.query('SELECT id, name, website, verified_domain, identity_domain FROM employers WHERE id <> $1', [board.employerId])).rows
    : [];
  const baseline = !board.initializedAt;
  let newCount = 0;
  let newEngineeringCount = 0;
  let engineeringCount = 0;
  const missingCount = board.provider === 'linkedin' ? 0 : existing.rows.filter((row) => row.is_active && !observedIds.includes(row.provider_job_id as string)).length;
  const checkedAt = new Date();
  const changedListingIds = new Set<string>();
  await withTransaction(async (client) => {
    for (const listing of listings) {
      const analysis = analyzeListing(listing, preferences);
      const classification = classifyListing(listing);
      const engineeringSpecialties = classification.engineeringSpecialties;
      const technologies = classification.technologies;
      if (engineeringSpecialties.length) engineeringCount += 1;
      const compensation = normalizeCompensation(listing.compensation);
      const listingEmails = config.enableEmailExtraction ? extractEmails(`${listing.descriptionHtml ?? ''}\n${listing.description}`, listing.originalUrl || listing.applicationUrl || board.boardUrl, 'job_listing') : [];
      const listingEmailEmployer = config.enableEmailExtraction ? resolveListingEmailEmployer(board, listing, emailEmployerCandidates) : null;
      const isNew = !existingIds.has(listing.providerJobId);
      const previous = existing.rows.find((row) => row.provider_job_id === listing.providerJobId);
      if (isNew) newCount += 1;
      if (isNew && engineeringSpecialties.length) newEngineeringCount += 1;
      const result = await client.query(`INSERT INTO job_listings
        (board_id, provider, provider_job_id, title, description_html, description, department, team, location, secondary_locations, remote_mode, geographic_restrictions, employment_type, seniority, compensation, compensation_min, compensation_max, compensation_currency, compensation_period, compensation_estimated, salary_backfilled_at, application_url, original_url, published_at, source_updated_at, first_observed_at, last_observed_at, last_successful_board_check, is_active, consecutive_missing_checks, personal_relevance, relevance_breakdown, location_signals, location_fit, location_fit_score, location_fit_reasons, raw, status, company_name, engineering_specialties, technologies, job_category, primary_specialty, classification_version, classification_method, classification_backfilled_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,now(),$21,$22,$23,$24,COALESCE((SELECT first_observed_at FROM job_listings WHERE board_id=$1 AND provider_job_id=$3),$25),$25,$25,true,0,$26,$27,$28,$29,$30,$31,$32,'new',$33,$34,$35,$36,$37,$38,$39,now())
        ON CONFLICT (board_id, provider_job_id) DO UPDATE SET title=EXCLUDED.title, description_html=EXCLUDED.description_html, description=EXCLUDED.description, department=EXCLUDED.department, team=EXCLUDED.team, location=EXCLUDED.location, secondary_locations=EXCLUDED.secondary_locations, remote_mode=EXCLUDED.remote_mode, geographic_restrictions=EXCLUDED.geographic_restrictions, employment_type=EXCLUDED.employment_type, seniority=EXCLUDED.seniority, compensation=EXCLUDED.compensation, compensation_min=EXCLUDED.compensation_min, compensation_max=EXCLUDED.compensation_max, compensation_currency=EXCLUDED.compensation_currency, compensation_period=EXCLUDED.compensation_period, compensation_estimated=EXCLUDED.compensation_estimated, salary_backfilled_at=now(), application_url=EXCLUDED.application_url, original_url=EXCLUDED.original_url, published_at=EXCLUDED.published_at, source_updated_at=EXCLUDED.source_updated_at, last_observed_at=EXCLUDED.last_observed_at, is_active=true, consecutive_missing_checks=0, personal_relevance=EXCLUDED.personal_relevance, relevance_breakdown=EXCLUDED.relevance_breakdown, location_signals=EXCLUDED.location_signals, location_fit=EXCLUDED.location_fit, location_fit_score=EXCLUDED.location_fit_score, location_fit_reasons=EXCLUDED.location_fit_reasons, raw=EXCLUDED.raw, company_name=EXCLUDED.company_name, engineering_specialties=EXCLUDED.engineering_specialties, technologies=EXCLUDED.technologies, job_category=EXCLUDED.job_category, primary_specialty=EXCLUDED.primary_specialty, classification_version=EXCLUDED.classification_version, classification_method=EXCLUDED.classification_method, classification_backfilled_at=now(), updated_at=now()
        WHERE job_listings.title IS DISTINCT FROM EXCLUDED.title
          OR job_listings.description_html IS DISTINCT FROM EXCLUDED.description_html
          OR job_listings.description IS DISTINCT FROM EXCLUDED.description
          OR job_listings.department IS DISTINCT FROM EXCLUDED.department
          OR job_listings.team IS DISTINCT FROM EXCLUDED.team
          OR job_listings.location IS DISTINCT FROM EXCLUDED.location
          OR job_listings.secondary_locations IS DISTINCT FROM EXCLUDED.secondary_locations
          OR job_listings.remote_mode IS DISTINCT FROM EXCLUDED.remote_mode
          OR job_listings.geographic_restrictions IS DISTINCT FROM EXCLUDED.geographic_restrictions
          OR job_listings.employment_type IS DISTINCT FROM EXCLUDED.employment_type
          OR job_listings.seniority IS DISTINCT FROM EXCLUDED.seniority
          OR job_listings.compensation IS DISTINCT FROM EXCLUDED.compensation
          OR job_listings.compensation_min IS DISTINCT FROM EXCLUDED.compensation_min
          OR job_listings.compensation_max IS DISTINCT FROM EXCLUDED.compensation_max
          OR job_listings.compensation_currency IS DISTINCT FROM EXCLUDED.compensation_currency
          OR job_listings.compensation_period IS DISTINCT FROM EXCLUDED.compensation_period
          OR job_listings.compensation_estimated IS DISTINCT FROM EXCLUDED.compensation_estimated
          OR job_listings.application_url IS DISTINCT FROM EXCLUDED.application_url
          OR job_listings.original_url IS DISTINCT FROM EXCLUDED.original_url
          OR job_listings.published_at IS DISTINCT FROM EXCLUDED.published_at
          OR job_listings.source_updated_at IS DISTINCT FROM EXCLUDED.source_updated_at
          OR job_listings.is_active IS DISTINCT FROM true
          OR job_listings.consecutive_missing_checks IS DISTINCT FROM 0
          OR job_listings.personal_relevance IS DISTINCT FROM EXCLUDED.personal_relevance
          OR job_listings.relevance_breakdown IS DISTINCT FROM EXCLUDED.relevance_breakdown
          OR job_listings.location_signals IS DISTINCT FROM EXCLUDED.location_signals
          OR job_listings.location_fit IS DISTINCT FROM EXCLUDED.location_fit
          OR job_listings.location_fit_score IS DISTINCT FROM EXCLUDED.location_fit_score
          OR job_listings.location_fit_reasons IS DISTINCT FROM EXCLUDED.location_fit_reasons
          OR job_listings.raw IS DISTINCT FROM EXCLUDED.raw
          OR job_listings.company_name IS DISTINCT FROM EXCLUDED.company_name
          OR job_listings.engineering_specialties IS DISTINCT FROM EXCLUDED.engineering_specialties
          OR job_listings.technologies IS DISTINCT FROM EXCLUDED.technologies
          OR job_listings.job_category IS DISTINCT FROM EXCLUDED.job_category
          OR job_listings.primary_specialty IS DISTINCT FROM EXCLUDED.primary_specialty
          OR job_listings.classification_version IS DISTINCT FROM EXCLUDED.classification_version
          OR job_listings.classification_method IS DISTINCT FROM EXCLUDED.classification_method
        RETURNING id`, [board.id, board.provider, listing.providerJobId, listing.title, listing.descriptionHtml ?? '', listing.description, listing.department ?? '', listing.team ?? '', listing.location ?? '', JSON.stringify(listing.secondaryLocations ?? []), listing.remoteMode ?? 'unknown', JSON.stringify(listing.geographicRestrictions ?? []), listing.employmentType ?? '', listing.seniority ?? '', JSON.stringify(listing.compensation ?? {}), compensation.min ?? null, compensation.max ?? null, compensation.currency ?? '', compensation.period ?? '', Boolean(compensation.estimated), listing.applicationUrl, listing.originalUrl, listing.publishedAt, listing.updatedAt, checkedAt, analysis.personalRelevance, JSON.stringify(analysis.relevanceBreakdown), JSON.stringify(analysis.locationSignals), analysis.locationFit, analysis.locationFitScore, JSON.stringify(analysis.locationFitReasons), JSON.stringify(listing.raw), listing.companyName ?? '', JSON.stringify(engineeringSpecialties), JSON.stringify(technologies), classification.jobCategory, classification.primarySpecialty, classification.version, classification.method]);
      let listingId = result.rows[0]?.id as string | undefined ?? previous?.id as string | undefined;
      if (!listingId) {
        const existingListing = await client.query('SELECT id FROM job_listings WHERE board_id=$1 AND provider_job_id=$2', [board.id, listing.providerJobId]);
        listingId = existingListing.rows[0]?.id as string | undefined;
      }
      if (!listingId) throw new Error(`Listing upsert returned no id for ${listing.providerJobId}`);
      if (board.provider === 'linkedin') {
        const companyEmployerId = await linkedinEmployerForListing(client, listing.companyName ?? '');
        if (companyEmployerId) await client.query('UPDATE job_listings SET employer_id=$1 WHERE id=$2 AND employer_id IS DISTINCT FROM $1', [companyEmployerId, listingId]);
        const companyLinkedInUrl = listing.raw && typeof listing.raw === 'object' && !Array.isArray(listing.raw)
          ? String((listing.raw as Record<string, unknown>).companyLinkedInUrl ?? '') : '';
        if (companyEmployerId && /^https:\/\/www\.linkedin\.com\/company\/[a-z\d-]+\/?$/i.test(companyLinkedInUrl)) {
          const socialLink = await client.query(`INSERT INTO company_social_links (employer_id, platform, profile_url, source_url) VALUES ($1,'linkedin',$2,$3)
            ON CONFLICT (employer_id, platform, profile_url) DO NOTHING RETURNING id`, [companyEmployerId, companyLinkedInUrl, listing.originalUrl || listing.applicationUrl]);
          if (socialLink.rows[0]) await client.query(`UPDATE employers SET social_enrichment_next_at=now(), company_size_next_attempt_at=now(), updated_at=now() WHERE id=$1`, [companyEmployerId]);
        }
      }
      if (result.rows[0]) changedListingIds.add(listingId);
      if (config.enableEmailExtraction) await reconcileListingEmails(client, listingId, listingEmails, listingEmailEmployer);
      const currentCompensation = { min: compensation.min ?? null, max: compensation.max ?? null, currency: compensation.currency ?? '', period: compensation.period ?? '' };
      const currentDescriptionHash = descriptionHash(listing.description);
      if (isNew) {
        if (!baseline) await recordListingEvent(client, listingId, board.id, 'first_observed', checkedAt, listing.updatedAt, {}, { title: listing.title, providerJobId: listing.providerJobId });
      } else {
        if (!previous.is_active) await recordListingEvent(client, listingId, board.id, 'reappeared', checkedAt, listing.updatedAt, { isActive: false }, { isActive: true });
        if (previous.title !== listing.title) await recordListingEvent(client, listingId, board.id, 'title_changed', checkedAt, listing.updatedAt, { title: previous.title }, { title: listing.title });
        if (previous.location !== (listing.location ?? '')) await recordListingEvent(client, listingId, board.id, 'location_changed', checkedAt, listing.updatedAt, { location: previous.location }, { location: listing.location ?? '' });
        if (previous.remote_mode !== (listing.remoteMode ?? 'unknown')) await recordListingEvent(client, listingId, board.id, 'work_mode_changed', checkedAt, listing.updatedAt, { workMode: previous.remote_mode }, { workMode: listing.remoteMode ?? 'unknown' });
        if (previous.employment_type !== (listing.employmentType ?? '')) await recordListingEvent(client, listingId, board.id, 'employment_type_changed', checkedAt, listing.updatedAt, { employmentType: previous.employment_type }, { employmentType: listing.employmentType ?? '' });
        const previousCompensation = { min: previous.compensation_min ?? null, max: previous.compensation_max ?? null, currency: previous.compensation_currency ?? '', period: previous.compensation_period ?? '' };
        if (JSON.stringify(previousCompensation) !== JSON.stringify(currentCompensation)) await recordListingEvent(client, listingId, board.id, 'compensation_changed', checkedAt, listing.updatedAt, previousCompensation, currentCompensation);
        if (previous.description_hash !== currentDescriptionHash) await recordListingEvent(client, listingId, board.id, 'description_changed', checkedAt, listing.updatedAt, { hash: previous.description_hash }, { hash: currentDescriptionHash });
      }
      if (isNew && !baseline && notificationEligible(analysis, preferences)) await client.query('INSERT INTO listing_notifications (listing_id) VALUES ($1) ON CONFLICT (listing_id) DO NOTHING', [listingId]);
    }
    for (const row of existing.rows) {
      if (board.provider !== 'linkedin' && row.is_active && !observedIds.includes(row.provider_job_id) && Number(row.consecutive_missing_checks) + 1 >= 3) {
        changedListingIds.add(row.id as string);
        await recordListingEvent(client, row.id, board.id, 'removed', checkedAt, null,
          { isActive: true, jobCategory: row.job_category, specialties: row.engineering_specialties, technologies: row.technologies, locationSignals: row.location_signals, remoteMode: row.remote_mode, employmentType: row.employment_type },
          { isActive: false, jobCategory: row.job_category, specialties: row.engineering_specialties, technologies: row.technologies, locationSignals: row.location_signals, remoteMode: row.remote_mode, employmentType: row.employment_type });
      }
    }
    if (board.provider !== 'linkedin') {
      await client.query(`UPDATE job_listings SET consecutive_missing_checks=consecutive_missing_checks+1, is_active=CASE WHEN consecutive_missing_checks+1 >= 3 THEN false ELSE is_active END, updated_at=now()
        WHERE board_id=$1 AND is_active=true AND NOT (provider_job_id = ANY($2::text[]))`, [board.id, observedIds]);
      await client.query(`UPDATE job_listing_emails SET is_active=false, updated_at=now()
        WHERE listing_id IN (SELECT id FROM job_listings WHERE board_id=$1 AND is_active=false)`, [board.id]);
      await client.query(`UPDATE company_email_sources SET is_active=false, updated_at=now()
        WHERE source_type='job_listing' AND listing_id IN (SELECT id FROM job_listings WHERE board_id=$1 AND is_active=false)`, [board.id]);
      await client.query(`UPDATE company_emails AS e SET is_active=EXISTS (SELECT 1 FROM company_email_sources s WHERE s.company_email_id=e.id AND s.is_active)
        WHERE e.id IN (SELECT company_email_id FROM company_email_sources WHERE listing_id IN (SELECT id FROM job_listings WHERE board_id=$1 AND is_active=false))`, [board.id]);
    }
    await client.query(`UPDATE employers e SET
      board_count=(SELECT count(*)::int FROM job_boards b WHERE b.employer_id=e.id),
      active_board_count=(SELECT count(*)::int FROM job_boards b WHERE b.employer_id=e.id AND b.status='active'),
      active_listing_count=m.active_listing_count,
      new_listings_7d=m.new_listings_7d, new_listings_30d=m.new_listings_30d,
      active_engineering=m.active_engineering, new_engineering_7d=m.new_engineering_7d, new_engineering_30d=m.new_engineering_30d,
      remote_listing_count=m.remote_listing_count, contract_listing_count=m.contract_listing_count,
      latest_hiring_activity=m.latest_hiring_activity, latest_listing_date=m.latest_listing_date,
      providers=m.providers,
      public_email_count=(SELECT count(*)::int FROM company_emails ce WHERE ce.employer_id=e.id AND ce.is_active),
      updated_at=now()
      FROM LATERAL (
        SELECT count(*) FILTER (WHERE l.is_active)::int AS active_listing_count,
          count(*) FILTER (WHERE l.is_active AND l.first_observed_at >= now()-interval '7 days' AND l.first_observed_at > COALESCE(b.initialized_at,'-infinity'::timestamptz))::int AS new_listings_7d,
          count(*) FILTER (WHERE l.is_active AND l.first_observed_at >= now()-interval '30 days' AND l.first_observed_at > COALESCE(b.initialized_at,'-infinity'::timestamptz))::int AS new_listings_30d,
          count(*) FILTER (WHERE l.is_active AND jsonb_array_length(l.engineering_specialties)>0)::int AS active_engineering,
          count(*) FILTER (WHERE l.is_active AND l.first_observed_at >= now()-interval '7 days' AND l.first_observed_at > COALESCE(b.initialized_at,'-infinity'::timestamptz) AND jsonb_array_length(l.engineering_specialties)>0)::int AS new_engineering_7d,
          count(*) FILTER (WHERE l.is_active AND l.first_observed_at >= now()-interval '30 days' AND l.first_observed_at > COALESCE(b.initialized_at,'-infinity'::timestamptz) AND jsonb_array_length(l.engineering_specialties)>0)::int AS new_engineering_30d,
          count(*) FILTER (WHERE l.is_active AND l.remote_mode='remote')::int AS remote_listing_count,
          count(*) FILTER (WHERE l.is_active AND lower(l.employment_type) LIKE '%contract%')::int AS contract_listing_count,
          max(l.last_observed_at) AS latest_hiring_activity,
          max(COALESCE(l.source_updated_at,l.published_at)) FILTER (WHERE l.is_active) AS latest_listing_date,
          COALESCE(array_agg(DISTINCT l.provider) FILTER (WHERE l.provider IS NOT NULL),'{}') AS providers
        FROM job_listings l LEFT JOIN job_boards b ON b.id=l.board_id
        WHERE COALESCE(l.employer_id,b.employer_id)=$1
      ) m
      WHERE e.id=$1`, [board.employerId]);
    await client.query(`UPDATE job_boards SET current_role_count=(SELECT count(*)::int FROM job_listings WHERE board_id=$1 AND is_active), initialized_at=COALESCE(initialized_at, now()), last_successful_poll=now(), last_attempted_poll=now(), last_new_listing_discovered=CASE WHEN $2 > 0 THEN now() ELSE last_new_listing_discovered END, consecutive_failure_count=0, last_error=NULL, updated_at=now() WHERE id=$1`, [board.id, newCount]);
    await client.query(`INSERT INTO listing_board_observations (board_id, listings_seen, active_engineering, new_listings, new_engineering, missing_listings) VALUES ($1,$2,$3,$4,$5,$6)`, [board.id, listings.length, engineeringCount, baseline ? 0 : newCount, baseline ? 0 : newEngineeringCount, missingCount]);
  });
  if (resolutionRetryAt) {
    await pool.query('UPDATE job_boards SET resolution_next_attempt_at=$2, updated_at=now() WHERE id=$1', [board.id, resolutionRetryAt]);
  } else if (resolutionAttempted) {
    await pool.query('UPDATE job_boards SET resolution_next_attempt_at=NULL WHERE id=$1', [board.id]);
  }
  if (changedListingIds.size) {
    const changed = await pool.query(`SELECT l.id, l.board_id, l.provider, l.provider_job_id, l.title, l.description, l.department, l.team, l.location,
        l.secondary_locations, l.remote_mode, l.geographic_restrictions, l.employment_type, l.seniority, l.compensation,
        l.compensation_min, l.compensation_max, l.compensation_currency, l.compensation_period, l.compensation_estimated,
        l.application_url, l.original_url, l.published_at, l.source_updated_at, l.first_observed_at, l.last_observed_at,
        l.last_successful_board_check, l.is_active, l.consecutive_missing_checks, l.personal_relevance, l.relevance_breakdown,
        l.location_signals, l.location_fit, l.location_fit_score, l.location_fit_reasons, l.status, l.company_name,
        l.engineering_specialties, l.technologies, l.job_category, l.primary_specialty, l.classification_version,
        l.classification_method, l.updated_at, b.board_identifier, b.status AS board_status, e.id AS employer_id, e.name AS employer_name
      FROM job_listings l JOIN job_boards b ON b.id=l.board_id JOIN employers e ON e.id=b.employer_id
      WHERE l.id = ANY($1::uuid[])`, [[...changedListingIds]]);
    for (const row of changed.rows) events.emit('listing', { action: row.is_active ? 'changed' : 'removed', listing: row });
  }
  const activity = await pool.query(`SELECT ev.id, ev.event_type, ev.observed_at, ev.source_updated_at, ev.previous_value, ev.current_value,
      l.id AS listing_id, l.title, l.provider, l.board_id, b.board_identifier, e.id AS employer_id, e.name AS employer_name
    FROM listing_events ev JOIN job_listings l ON l.id=ev.listing_id JOIN job_boards b ON b.id=ev.board_id JOIN employers e ON e.id=b.employer_id
    WHERE ev.board_id=$1 AND ev.observed_at=$2 ORDER BY ev.id`, [board.id, checkedAt]);
  for (const row of activity.rows) events.emit('company-activity', { ...row, activity_type: 'listing_event', activity_at: row.observed_at });
  const observation = await pool.query(`SELECT o.id, 'board_observation' AS activity_type, o.observed_at AS activity_at, o.observed_at,
      o.board_id, b.board_identifier, b.provider, o.listings_seen, o.active_engineering, o.new_listings, o.new_engineering, o.missing_listings,
      e.id AS employer_id, e.name AS employer_name
    FROM listing_board_observations o JOIN job_boards b ON b.id=o.board_id JOIN employers e ON e.id=b.employer_id
    WHERE o.board_id=$1 AND o.observed_at=$2`, [board.id, checkedAt]);
  if (observation.rows[0]) events.emit('company-activity', observation.rows[0]);
  const result = { status: 'completed' as const, listingsSeen: listings.length, newListings: newCount };
  await finishPollTask(taskId, result);
  events.emit('listings', { boardId: board.id, provider: board.provider, newCount, count: listings.length });
  return result;
}

async function pollListingLane(linkedInOnly: boolean) {
  if (linkedInOnly ? pollingLinkedIn : polling) return;
  if (linkedInOnly) pollingLinkedIn = true;
  else polling = true;
  try {
    if (!linkedInOnly) await ensureAggregatorBoards();
    const taskProviderFilter = linkedInOnly ? "provider='linkedin'" : "provider <> 'linkedin'";
    await pool.query(`UPDATE listing_poll_tasks
      SET status='failed', completed_at=now(), error=COALESCE(error, 'Poller stopped before task completed')
      WHERE status IN ('queued', 'running')
        AND COALESCE(started_at, queued_at) < now() - interval '30 minutes'
        AND board_id IN (SELECT id FROM job_boards WHERE ${taskProviderFilter})`);
    const preferences = await getPreferences();
    const queued = await queuePollTasks(await boardRows(linkedInOnly));
    if (queued.length) events.emit('listing-task', { status: 'queued', count: queued.length, lane: linkedInOnly ? 'linkedin' : 'boards' });
    await runWithConcurrency(queued, config.listingsPollConcurrency, async ({ board, taskId }) => {
      try { await processBoard(board, preferences, taskId); }
      catch (error) {
        const message = await markFailure(board, error);
        await finishPollTask(taskId, { status: 'failed', listingsSeen: 0, newListings: 0, error: message });
      }
    });
  }
  finally {
    if (linkedInOnly) pollingLinkedIn = false;
    else polling = false;
  }
}

export async function pollListings() {
  await Promise.all([pollListingLane(false), pollListingLane(true)]);
}

function startListingLane(linkedInOnly: boolean, intervalMs: number) {
  const laneName = linkedInOnly ? 'LinkedIn' : 'ATS listing';
  const poll = () => void trackTask(linkedInOnly ? 'listing_poll_linkedin' : 'listing_poll_boards', () => pollListingLane(linkedInOnly)).catch((error) => console.error(`${laneName} poll failed`, error));
  poll();
  return setInterval(poll, intervalMs);
}

export function startListingPolling(intervalMs: number) {
  return startListingLane(false, intervalMs);
}

export function startLinkedInListingPolling(intervalMs: number) {
  return startListingLane(true, intervalMs);
}

export function listingNotificationEligibleForTest(analysis: ReturnType<typeof analyzeListing>, preferences: Awaited<ReturnType<typeof getPreferences>>) { return notificationEligible(analysis, preferences); }
