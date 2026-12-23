import type { PoolClient } from 'pg';
import type { AtsProvider } from '../types.js';
import { isAtsDomain, normalizeCompanyDomain, normalizeCompanyName, type CompanyIdentity } from './identity.js';

export type EmployerRow = { id: string; name: string; website: string; verified_domain: string; identity_domain: string; identity_name_source: string; identity_domain_source: string };

type BoardIdentityInput = {
  boardId?: string;
  currentEmployerId?: string | null;
  provider: AtsProvider;
  boardIdentifier: string;
  identity: CompanyIdentity;
  provisionalName?: string;
};

function domainForEmployer(row: EmployerRow): string {
  return normalizeCompanyDomain(row.identity_domain) || normalizeCompanyDomain(row.verified_domain) || normalizeCompanyDomain(row.website);
}

function isUsableName(value: string): boolean {
  const normalized = normalizeCompanyName(value);
  return normalized.length >= 3 && !/^(greenhouse|ashby|lever|jobs|careers|jobboard)$/.test(normalized);
}

async function employers(client: PoolClient): Promise<EmployerRow[]> {
  const result = await client.query(`SELECT id, name, website, verified_domain, identity_domain, identity_name_source, identity_domain_source FROM employers`);
  return result.rows as EmployerRow[];
}

function hasStrongBoardIdentity(identity: CompanyIdentity): boolean {
  return Boolean(identity.domain && normalizeCompanyDomain(identity.domain));
}

function hasUsableCurrentIdentity(row: EmployerRow): boolean {
  return Boolean(domainForEmployer(row)) && !isAtsDomain(row.website);
}

export function matchEmployer(rows: EmployerRow[], identity: CompanyIdentity, currentEmployerId?: string | null): EmployerRow | undefined {
  const current = rows.find((row) => row.id === currentEmployerId);
  // A manually attached board is an explicit user decision. Keep it attached
  // even if the public page suggests another identity.
  if (current && (current.identity_name_source === 'manual' || current.identity_domain_source === 'manual')) return current;
  const domain = identity.domain ? normalizeCompanyDomain(identity.domain) : '';
  if (domain) {
    const matches = rows.filter((row) => domainForEmployer(row) === domain);
    if (matches.length === 1) return matches[0];
  }
  // A redirect-backed name is useful for legitimate domain changes (for
  // example, an old ATS board now redirecting to the company's new domain).
  // Do not apply this to title-only names, which are often just page copy.
  const name = identity.name && isUsableName(identity.name) ? normalizeCompanyName(identity.name) : '';
  if (name && (identity.sources.includes('ats_redirect') || identity.sources.includes('ats_board_title'))) {
    const matches = rows.filter((row) => normalizeCompanyName(row.name) === name);
    if (matches.length === 1) return matches[0];
  }
  // Names from page titles and social metadata are not unique enough to move
  // a board between employers. If a strong identity disagrees with the
  // current employer, let the caller create a new entity instead.
  if (hasStrongBoardIdentity(identity)) return undefined;
  // A title such as "Jobs at Example" is strong enough to repair a board
  // that is currently attached to an entity whose only identity is an ATS
  // host. This does not permit title-only reassignment from a real company.
  if (current && identity.sources.includes('ats_board_title') && name && !hasUsableCurrentIdentity(current)
    && normalizeCompanyName(current.name) !== name) return undefined;
  return current;
}

export async function deleteEmployerIfOrphaned(client: PoolClient, employerId: string | null | undefined, survivorId?: string | null) {
  if (!employerId || !survivorId || employerId === survivorId) return;
  await client.query(`UPDATE employers AS survivor
    SET company_size=CASE
          WHEN survivor.company_size IN ('', 'unknown') AND source.company_size NOT IN ('', 'unknown') THEN source.company_size
          ELSE survivor.company_size
        END,
        employee_count=COALESCE(survivor.employee_count, source.employee_count),
        updated_at=now()
    FROM employers AS source
    WHERE source.id=$1 AND survivor.id=$2`, [employerId, survivorId]);
  await client.query(`DELETE FROM employers e
    WHERE e.id=$1
      AND NOT EXISTS (SELECT 1 FROM job_boards b WHERE b.employer_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM job_listings l WHERE l.employer_id=e.id)`, [employerId]);
}

function shouldPreserve(source: string): boolean {
  return source === 'manual';
}

async function updateIdentity(client: PoolClient, employer: EmployerRow, identity: CompanyIdentity, provisionalName?: string) {
  const name = identity.name || provisionalName || '';
  const domain = identity.domain ? normalizeCompanyDomain(identity.domain) : '';
  const nameSource = identity.sources.find((source) => source === 'ats_board_page' || source === 'ats_board_title' || source === 'ats_payload' || source === 'ats_redirect') || (name ? 'ats_slug' : 'legacy');
  const domainSource = domain
    ? (identity.sources.includes('tinyfish_website') ? 'tinyfish_website' : identity.sources.includes('domain_candidate') ? 'domain_candidate' : identity.sources.includes('ats_redirect') ? 'ats_redirect' : identity.sources.includes('ats_board_page') ? 'ats_board_page' : 'ats_payload')
    : '';
  const assignments: string[] = ['identity_last_observed_at=now()'];
  const values: unknown[] = [];
  // A failed refresh must not erase evidence or lower confidence from an
  // earlier successful resolution. Keep prior identity metadata unless this
  // pass found a domain or there was no usable domain to preserve.
  if (domain || !domainForEmployer(employer)) {
    values.push(JSON.stringify(identity.evidence)); assignments.push(`identity_evidence=$${values.length}`);
    values.push(identity.confidence); assignments.push(`identity_confidence=$${values.length}`);
  }
  if (name && !shouldPreserve(employer.identity_name_source) && (employer.identity_name_source === 'legacy' || employer.identity_name_source === 'ats_slug' || !employer.name)) {
    values.push(name); assignments.push(`name=$${values.length}`);
    values.push(nameSource); assignments.push(`identity_name_source=$${values.length}`);
  }
  if (domain && !shouldPreserve(employer.identity_domain_source)) {
    values.push(domain); assignments.push(`identity_domain=$${values.length}`);
    values.push(domainSource); assignments.push(`identity_domain_source=$${values.length}`);
    if (!employer.website || isAtsDomain(employer.website) || normalizeCompanyDomain(employer.website) === '') {
      values.push(`https://${domain}`); assignments.push(`website=$${values.length}`);
    }
  }
  values.push(employer.id);
  await client.query(`UPDATE employers SET ${assignments.join(', ')}, updated_at=now() WHERE id=$${values.length}`, values);
}

export async function ensureEmployerForBoard(client: PoolClient, input: BoardIdentityInput): Promise<string> {
  const rows = await employers(client);
  const matched = matchEmployer(rows, input.identity, input.currentEmployerId);
  if (matched) {
    await updateIdentity(client, matched, input.identity, input.provisionalName);
    if (input.boardId && matched.id !== input.currentEmployerId) {
      await client.query('UPDATE job_boards SET employer_id=$1, updated_at=now() WHERE id=$2', [matched.id, input.boardId]);
      await deleteEmployerIfOrphaned(client, input.currentEmployerId, matched.id);
    }
    return matched.id;
  }
  const name = input.identity.name || input.provisionalName || input.boardIdentifier;
  const domain = input.identity.domain ? normalizeCompanyDomain(input.identity.domain) : '';
  const inserted = await client.query(`INSERT INTO employers (name, website, identity_domain, identity_name_source, identity_domain_source, identity_confidence, identity_evidence, identity_last_observed_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,now())
    ON CONFLICT (name, website) DO UPDATE SET
      identity_evidence=employers.identity_evidence || EXCLUDED.identity_evidence,
      identity_last_observed_at=now(), updated_at=now()
    RETURNING id`, [name, domain ? `https://${domain}` : '', domain, input.identity.sources.find((source) => source === 'ats_board_page' || source === 'ats_board_title' || source === 'ats_payload' || source === 'ats_redirect' || source === 'domain_candidate') ?? (name ? 'ats_slug' : 'legacy'), domain ? (input.identity.sources.includes('domain_candidate') ? 'domain_candidate' : input.identity.sources.includes('ats_redirect') ? 'ats_redirect' : input.identity.sources.includes('ats_board_page') ? 'ats_board_page' : 'ats_payload') : 'legacy', input.identity.confidence, JSON.stringify(input.identity.evidence)]);
  const employerId = inserted.rows[0].id as string;
  if (input.boardId) {
    await client.query('UPDATE job_boards SET employer_id=$1, updated_at=now() WHERE id=$2', [employerId, input.boardId]);
    if (employerId !== input.currentEmployerId) await deleteEmployerIfOrphaned(client, input.currentEmployerId, employerId);
  }
  return employerId;
}

export async function resolveExistingBoardEmployer(client: PoolClient, input: BoardIdentityInput): Promise<string> {
  return ensureEmployerForBoard(client, input);
}
