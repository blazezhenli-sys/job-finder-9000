import { config } from '../config.js';
import { trackTask } from '../metrics.js';
import { pool, withTransaction } from '../db.js';
import { events } from '../pipeline-service.js';
import { companySizeFromEmployeeCount, fetchCompanyEnrichment, type SocialLink } from './enrichment.js';
import { emailSourceKey } from './emails.js';
import { normalizeCompanyDomain } from './identity.js';

let running = false;
const enrichmentBatchSize = 500;
const enrichmentScanBatchSize = 1_000;

type EnrichmentResult = { status: 'completed' | 'failed'; linksFound: number; emailsFound: number; pagesFetched: number; careerUrl?: string; companySize?: string; employeeCount?: number | null; companySizeRetryable?: boolean; linkedinStatus?: string; socialSearchSucceeded?: boolean; error?: string };

type EmployerEnrichmentCandidate = { website?: string; verified_domain?: string; identity_domain?: string };

function enrichmentWebsite(employer: EmployerEnrichmentCandidate): string {
  const website = String(employer.website ?? '').trim();
  if (normalizeCompanyDomain(website)) return website;
  for (const value of [employer.verified_domain, employer.identity_domain]) {
    const domain = normalizeCompanyDomain(String(value ?? ''));
    if (domain) return `https://${domain}`;
  }
  return '';
}

async function finishTask(taskId: string, employerId: string, result: EnrichmentResult) {
  const intervalMs = config.companyEnrichmentIntervalMs;
  const intervalSql = `now() + ($2::text || ' milliseconds')::interval`;
  await pool.query(`UPDATE company_enrichment_tasks SET status=$2, completed_at=now(), links_found=$3, emails_found=$4, pages_fetched=$5, career_url=$6, error=$7, linkedin_status=$8, linkedin_employee_count=$9 WHERE id=$1`, [taskId, result.status, result.linksFound, result.emailsFound, result.pagesFetched, result.careerUrl ?? '', result.error ?? null, result.linkedinStatus ?? 'not_checked', result.employeeCount ?? null]);
  if (result.status === 'completed') {
    await pool.query(`UPDATE employers SET social_enrichment_last_attempted_at=now(), social_enrichment_last_success_at=now(), social_enrichment_next_at=${intervalSql}, social_enrichment_error=NULL,
      career_url=COALESCE(NULLIF($3,''), career_url), career_url_source=CASE WHEN $3='' THEN career_url_source ELSE 'company_homepage' END,
      company_size=CASE WHEN company_size IN ('', 'unknown') AND $4 <> 'unknown' THEN $4 ELSE company_size END,
      employee_count=COALESCE(employee_count, $5),
      company_size_next_attempt_at=${intervalSql},
      updated_at=now() WHERE id=$1`, [employerId, intervalMs, result.careerUrl ?? '', result.companySize ?? 'unknown', result.employeeCount ?? null]);
    if (config.enableEmailExtraction) await pool.query(`UPDATE employers SET email_enrichment_last_attempted_at=now(), email_enrichment_last_success_at=now(), email_enrichment_next_at=now() + ($2::text || ' milliseconds')::interval, email_enrichment_error=NULL, updated_at=now() WHERE id=$1`, [employerId, intervalMs]);
  } else {
    await pool.query(`UPDATE employers SET social_enrichment_last_attempted_at=now(), social_enrichment_next_at=now() + ($3::text || ' milliseconds')::interval, social_enrichment_error=$2,
      company_size=CASE WHEN company_size IN ('', 'unknown') AND $4 <> 'unknown' THEN $4 ELSE company_size END,
      employee_count=COALESCE(employee_count, $5), company_size_next_attempt_at=now() + ($3::text || ' milliseconds')::interval,
      updated_at=now() WHERE id=$1`, [employerId, result.error ?? 'Enrichment failed', intervalMs, result.companySize ?? 'unknown', result.employeeCount ?? null]);
    if (config.enableEmailExtraction) await pool.query(`UPDATE employers SET email_enrichment_last_attempted_at=now(), email_enrichment_next_at=now() + ($3::text || ' milliseconds')::interval, email_enrichment_error=$2, updated_at=now() WHERE id=$1`, [employerId, result.error ?? 'Enrichment failed', intervalMs]);
  }
  events.emit('company-enrichment-task', { taskId, employerId, ...result });
}

async function queueDueTasks(): Promise<Array<{ employerId: string; taskId: string }>> {
  const queued: Array<{ employerId: string; taskId: string }> = [];
  let offset = 0;
  while (queued.length < enrichmentBatchSize) {
    const employers = await pool.query(`SELECT id, website, verified_domain, identity_domain FROM employers
      WHERE ((website <> '' OR verified_domain <> '' OR identity_domain <> '') OR EXISTS (
          SELECT 1 FROM company_social_links sl WHERE sl.employer_id=employers.id AND sl.platform='linkedin' AND sl.is_active
        ))
        AND ((social_enrichment_next_at IS NULL OR social_enrichment_next_at <= now()) OR (
          (company_size_next_attempt_at IS NULL OR company_size_next_attempt_at <= now())
          AND EXISTS (SELECT 1 FROM company_social_links sl WHERE sl.employer_id=employers.id AND sl.platform='linkedin' AND sl.is_active)
        ))
      ORDER BY social_enrichment_next_at NULLS FIRST, created_at, id
      LIMIT $1 OFFSET $2`, [enrichmentScanBatchSize, offset]);
    if (!employers.rows.length) break;
    for (const employer of employers.rows) {
      if (queued.length >= enrichmentBatchSize) break;
      if (!enrichmentWebsite(employer)) {
        const linkedin = await pool.query(`SELECT 1 FROM company_social_links WHERE employer_id=$1 AND platform='linkedin' AND is_active LIMIT 1`, [employer.id]);
        if (!linkedin.rows[0]) continue;
      }
      const task = await pool.query(`INSERT INTO company_enrichment_tasks (employer_id, status) VALUES ($1,'queued') ON CONFLICT DO NOTHING RETURNING id`, [employer.id]);
      if (task.rows[0]) queued.push({ employerId: employer.id, taskId: task.rows[0].id });
    }
    if (employers.rows.length < enrichmentScanBatchSize) break;
    offset += employers.rows.length;
  }
  return queued;
}

async function processTask(task: { employerId: string; taskId: string }) {
  await pool.query(`UPDATE company_enrichment_tasks SET status='running', started_at=now() WHERE id=$1`, [task.taskId]);
  events.emit('company-enrichment-task', { taskId: task.taskId, employerId: task.employerId, status: 'running' });
  try {
    const employer = await pool.query(`SELECT e.name, e.website, e.verified_domain, e.identity_domain, e.employee_count,
      (SELECT profile_url FROM company_social_links WHERE employer_id=e.id AND platform='linkedin' AND is_active ORDER BY last_seen_at DESC LIMIT 1) AS linkedin_url
      FROM employers e WHERE e.id=$1`, [task.employerId]);
    const existingSocialLinks = await pool.query(`SELECT platform, profile_url, source_url
      FROM company_social_links WHERE employer_id=$1 AND is_active`, [task.employerId]);
    const knownSocialLinks: SocialLink[] = existingSocialLinks.rows.map((row) => ({ platform: row.platform as SocialLink['platform'], profileUrl: row.profile_url, sourceUrl: row.source_url }));
    const website = enrichmentWebsite(employer.rows[0] ?? {});
    const enrichment = await fetchCompanyEnrichment(website, employer.rows[0]?.linkedin_url ?? '', employer.rows[0]?.name ?? '', knownSocialLinks);
    const savedEmployeeCount = employer.rows[0]?.employee_count == null ? null : Number(employer.rows[0].employee_count);
    const sizeFromCount = companySizeFromEmployeeCount(savedEmployeeCount ?? enrichment.employeeCount);
    const companySize = enrichment.companySize === 'unknown' ? sizeFromCount : enrichment.companySize;
    const emails = enrichment.emails;
    await withTransaction(async (client) => {
      for (const link of enrichment.socialLinks) await client.query(`INSERT INTO company_social_links (employer_id, platform, profile_url, source_url)
        VALUES ($1,$2,$3,$4)
        ON CONFLICT (employer_id, platform, profile_url) DO UPDATE SET last_seen_at=now(), is_active=true, source_url=EXCLUDED.source_url, updated_at=now()`, [task.employerId, link.platform, link.profileUrl, link.sourceUrl]);
      if (config.enableEmailExtraction) for (const email of emails) {
        const canonical = await client.query(`INSERT INTO company_emails (employer_id, email, category) VALUES ($1,$2,$3)
          ON CONFLICT (employer_id, email) DO UPDATE SET category=EXCLUDED.category, is_active=true, last_seen_at=now(), updated_at=now() RETURNING id`, [task.employerId, email.email, email.category]);
        await client.query(`INSERT INTO company_email_sources (company_email_id, source_type, source_url, source_key, evidence)
          VALUES ($1,'company_page',$2,$3,$4)
          ON CONFLICT (source_key) DO UPDATE SET evidence=EXCLUDED.evidence, is_active=true, last_seen_at=now(), updated_at=now()`, [canonical.rows[0].id, email.sourceUrl, emailSourceKey(`company-page:${task.employerId}`, email.email, email.sourceUrl), email.evidence]);
      }
      if (config.enableEmailExtraction) {
        for (const pageUrl of enrichment.scannedEmailPageUrls) await client.query(`UPDATE company_email_sources SET is_active=false, updated_at=now()
          WHERE source_type='company_page' AND source_url=$1 AND source_key LIKE $2`, [pageUrl, `company-page:${task.employerId}:%`]);
        for (const email of emails) await client.query(`UPDATE company_email_sources SET is_active=true, last_seen_at=now(), updated_at=now()
          WHERE source_type='company_page' AND source_url=$1 AND source_key=$2`, [email.sourceUrl, emailSourceKey(`company-page:${task.employerId}`, email.email, email.sourceUrl)]);
        await client.query(`UPDATE company_emails AS e SET is_active=EXISTS (SELECT 1 FROM company_email_sources s WHERE s.company_email_id=e.id AND s.is_active)
          WHERE e.employer_id=$1`, [task.employerId]);
      }
    });
    const error = [enrichment.websiteError, enrichment.socialSearchError].filter(Boolean).join('; ') || undefined;
    await finishTask(task.taskId, task.employerId, { status: enrichment.socialSearchSucceeded ? 'completed' : 'failed', linksFound: enrichment.socialLinks.length, emailsFound: emails.length, pagesFetched: enrichment.pagesFetched, careerUrl: enrichment.careerUrl, companySize, employeeCount: enrichment.employeeCount, companySizeRetryable: enrichment.companySizeRetryable, linkedinStatus: enrichment.linkedinStatus, socialSearchSucceeded: enrichment.socialSearchSucceeded, error });
  } catch (error) {
    await finishTask(task.taskId, task.employerId, { status: 'failed', linksFound: 0, emailsFound: 0, pagesFetched: 0, error: error instanceof Error ? error.message : String(error), linkedinStatus: 'not_checked' });
  }
}

export async function enrichCompanies() {
  if (running) return;
  running = true;
  try {
    await pool.query(`UPDATE company_enrichment_tasks SET status='failed', completed_at=now(), error=COALESCE(error,'Worker stopped before task completed') WHERE status IN ('queued','running')`);
    let totalProcessed = 0;
    let batchNumber = 0;
    while (true) {
      const queued = await queueDueTasks();
      if (!queued.length) break;
      batchNumber += 1;
      console.info(`Company enrichment batch ${batchNumber}: queued ${queued.length} task(s)`);
      await runWithConcurrency(queued, config.companyEnrichmentConcurrency, processTask);
      totalProcessed += queued.length;
    }
    if (totalProcessed) console.info(`Company enrichment cycle complete: processed ${totalProcessed} task(s)`);
  } finally { running = false; }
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

export function startCompanyEnrichment(intervalMs: number) {
  const run = () => void trackTask('company_enrichment', enrichCompanies).catch((error) => console.error('company enrichment failed', error));
  run();
  return setInterval(run, 60_000);
}
