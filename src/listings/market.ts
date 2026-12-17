import { pool } from '../db.js';
import { LISTING_CLASSIFICATION_VERSION } from './classification.js';

export type MarketQuery = {
  active?: string;
  provider?: string;
  category?: string | string[];
  specialty?: string;
  technology?: string;
  employer?: string;
  companySize?: string | string[];
  q?: string;
  region?: string;
  country?: string;
  remoteEligibility?: string;
  workMode?: string;
  employmentType?: string;
  seniority?: string;
  location?: string;
  salaryCurrency?: string;
  minSalary?: string;
  maxSalary?: string;
  publishedAfter?: string;
  publishedBefore?: string;
  maxAgeDays?: string;
  firstObservedAfter?: string;
  limit?: string;
  offset?: string;
  sort?: string;
};

const providers = ['greenhouse', 'ashby', 'lever', 'remotive', 'adzuna'];
const workModes = ['remote', 'hybrid', 'onsite', 'unknown'];
const eligibilityModes = ['worldwide', 'regional', 'country_specific', 'unknown'];

export function requestedCategories(value: unknown): string[] {
  return requestedValues(value);
}

export function requestedValues(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.flatMap((item) => typeof item === 'string' ? item.split(',') : []).map((item) => item.trim()).filter(Boolean))];
}

function finiteNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function marketWhere(query: MarketQuery, values: unknown[], alias = 'l'): string {
  const conditions: string[] = [];
  if (query.active !== 'all') conditions.push(`${alias}.is_active = ${query.active === 'false' ? 'false' : 'true'}`);
  if (query.provider && providers.includes(query.provider)) { values.push(query.provider); conditions.push(`${alias}.provider = $${values.length}`); }
  const categories = requestedCategories(query.category);
  if (categories.length) { values.push(categories); conditions.push(`COALESCE(NULLIF(${alias}.job_category, ''), 'unknown') = ANY($${values.length}::text[])`); }
  if (query.specialty) { values.push(query.specialty); conditions.push(`${alias}.engineering_specialties ? $${values.length}`); }
  if (query.technology) { values.push(query.technology); conditions.push(`${alias}.technologies ? $${values.length}`); }
  if (query.employer) { values.push(`%${query.employer}%`); conditions.push(`e.name ILIKE $${values.length}`); }
  const companySizes = requestedValues(query.companySize).filter((value) => ['micro','small','medium','large','enterprise','mega_enterprise','unknown'].includes(value));
  if (companySizes.length) { values.push(companySizes); conditions.push(`e.company_size = ANY($${values.length}::text[])`); }
  if (query.q) { values.push(query.q); conditions.push(`to_tsvector('simple', coalesce(${alias}.title, '') || ' ' || coalesce(${alias}.description, '')) @@ plainto_tsquery('simple', $${values.length})`); }
  if (query.region) { values.push(query.region); conditions.push(`${alias}.location_signals->'regions' ? $${values.length}`); }
  if (query.country) { values.push(query.country); conditions.push(`(${alias}.location_signals->'countries' ? $${values.length} OR ${alias}.location_signals->'locations' ? $${values.length})`); }
  if (query.remoteEligibility && eligibilityModes.includes(query.remoteEligibility)) { values.push(query.remoteEligibility); conditions.push(`${alias}.location_signals->>'workEligibility' = $${values.length}`); }
  if (query.workMode && workModes.includes(query.workMode)) { values.push(query.workMode); conditions.push(`${alias}.remote_mode = $${values.length}`); }
  if (query.employmentType) { values.push(`%${query.employmentType}%`); conditions.push(`${alias}.employment_type ILIKE $${values.length}`); }
  if (query.seniority) { values.push(`%${query.seniority}%`); conditions.push(`${alias}.seniority ILIKE $${values.length}`); }
  if (query.location) { values.push(`%${query.location}%`); conditions.push(`(${alias}.location ILIKE $${values.length} OR ${alias}.secondary_locations::text ILIKE $${values.length} OR ${alias}.geographic_restrictions::text ILIKE $${values.length})`); }
  if (query.salaryCurrency) { values.push(query.salaryCurrency.toUpperCase()); conditions.push(`${alias}.compensation_currency = $${values.length}`); }
  const minSalary = finiteNumber(query.minSalary);
  if (minSalary !== undefined && minSalary > 0) { values.push(minSalary); conditions.push(`COALESCE(${alias}.compensation_max, ${alias}.compensation_min) >= $${values.length}`); }
  const maxSalary = finiteNumber(query.maxSalary);
  if (maxSalary !== undefined && maxSalary > 0) { values.push(maxSalary); conditions.push(`COALESCE(${alias}.compensation_min, ${alias}.compensation_max) <= $${values.length}`); }
  const maxAgeDays = finiteNumber(query.maxAgeDays);
  if (maxAgeDays !== undefined && maxAgeDays > 0) { values.push(maxAgeDays); conditions.push(`GREATEST(COALESCE(${alias}.published_at, '-infinity'::timestamptz), ${alias}.first_observed_at) >= now() - ($${values.length}::text || ' days')::interval`); }
  if (query.publishedAfter && !Number.isNaN(Date.parse(query.publishedAfter))) { values.push(query.publishedAfter); conditions.push(`${alias}.published_at >= $${values.length}::timestamptz`); }
  if (query.publishedBefore && !Number.isNaN(Date.parse(query.publishedBefore))) { values.push(query.publishedBefore); conditions.push(`${alias}.published_at < ($${values.length}::date + interval '1 day')`); }
  if (query.firstObservedAfter && !Number.isNaN(Date.parse(query.firstObservedAfter))) { values.push(query.firstObservedAfter); conditions.push(`${alias}.first_observed_at >= $${values.length}::timestamptz`); }
  return conditions.length ? conditions.join(' AND ') : 'TRUE';
}

export async function getMarketSummary(query: MarketQuery) {
  const values: unknown[] = [];
  const where = marketWhere(query, values);
  const from = `job_listings l JOIN job_boards b ON b.id=l.board_id JOIN employers e ON e.id=b.employer_id`;
  const limit = Math.min(100, Math.max(1, finiteNumber(query.limit) ?? 50));
  const offset = Math.max(0, finiteNumber(query.offset) ?? 0);
  const orderBy = query.sort === 'first_observed' ? 'l.first_observed_at DESC NULLS LAST, l.id' : query.sort === 'salary' ? 'COALESCE(l.compensation_max, l.compensation_min) DESC NULLS LAST, l.id' : 'l.source_updated_at DESC NULLS LAST, l.first_observed_at DESC, l.id';
  const [totals, categories, specialties, technologies, providersResult, workModesResult, employmentTypes, seniority, regions, countries, employers, quality, listings] = await Promise.all([
    pool.query(`SELECT count(*)::int AS active_listings,
      count(DISTINCT e.id)::int AS monitored_employers,
      count(*) FILTER (WHERE jsonb_array_length(COALESCE(l.engineering_specialties,'[]'::jsonb)) > 0)::int AS engineering_openings,
      count(*) FILTER (WHERE l.remote_mode='remote')::int AS remote_openings,
      count(*) FILTER (WHERE l.employment_type ILIKE '%contract%' OR l.employment_type ILIKE '%freelance%')::int AS contract_openings,
      count(*) FILTER (WHERE l.compensation_min IS NOT NULL OR l.compensation_max IS NOT NULL)::int AS listings_with_compensation,
      count(*) FILTER (WHERE l.first_observed_at >= now() - interval '7 days')::int AS observed_last_7_days,
      count(*) FILTER (WHERE l.first_observed_at >= now() - interval '7 days' AND l.first_observed_at > b.initialized_at)::int AS new_listings_last_7_days
      FROM ${from} WHERE ${where}`, values),
    pool.query(`SELECT COALESCE(NULLIF(l.job_category,''),'unknown') AS value, count(*)::int AS count FROM ${from} WHERE ${where} GROUP BY 1 ORDER BY count DESC, value`, values),
    pool.query(`SELECT facet.value, count(*)::int AS count FROM ${from} CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.engineering_specialties,'[]'::jsonb)) AS facet(value) WHERE ${where} GROUP BY facet.value ORDER BY count DESC, facet.value`, values),
    pool.query(`SELECT facet.value, count(*)::int AS count FROM ${from} CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.technologies,'[]'::jsonb)) AS facet(value) WHERE ${where} GROUP BY facet.value ORDER BY count DESC, facet.value`, values),
    pool.query(`SELECT l.provider AS value, count(*)::int AS count FROM ${from} WHERE ${where} GROUP BY l.provider ORDER BY count DESC, l.provider`, values),
    pool.query(`SELECT l.remote_mode AS value, count(*)::int AS count FROM ${from} WHERE ${where} GROUP BY l.remote_mode ORDER BY count DESC, l.remote_mode`, values),
    pool.query(`SELECT COALESCE(NULLIF(l.employment_type,''),'unknown') AS value, count(*)::int AS count FROM ${from} WHERE ${where} GROUP BY 1 ORDER BY count DESC, value LIMIT 25`, values),
    pool.query(`SELECT COALESCE(NULLIF(l.seniority,''),'unknown') AS value, count(*)::int AS count FROM ${from} WHERE ${where} GROUP BY 1 ORDER BY count DESC, value LIMIT 25`, values),
    pool.query(`SELECT facet.value, count(*)::int AS count FROM ${from} CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.location_signals->'regions','[]'::jsonb)) AS facet(value) WHERE ${where} GROUP BY facet.value ORDER BY count DESC, facet.value LIMIT 25`, values),
    pool.query(`SELECT facet.value, count(*)::int AS count FROM ${from} CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.location_signals->'countries', l.location_signals->'locations', '[]'::jsonb)) AS facet(value) WHERE ${where} GROUP BY facet.value ORDER BY count DESC, facet.value LIMIT 50`, values),
    pool.query(`SELECT e.id AS employer_id, e.name AS value, count(*)::int AS listings, count(*) FILTER (WHERE jsonb_array_length(COALESCE(l.engineering_specialties,'[]'::jsonb)) > 0)::int AS engineering, count(*) FILTER (WHERE l.remote_mode='remote')::int AS remote FROM ${from} WHERE ${where} GROUP BY e.id, e.name ORDER BY engineering DESC, listings DESC, e.name LIMIT 50`, values),
    pool.query(`SELECT count(*)::int AS listings,
      count(*) FILTER (WHERE l.classification_version >= $${values.length + 1})::int AS classified,
      count(*) FILTER (WHERE l.location_signals ? 'workEligibility')::int AS location_classified,
      count(*) FILTER (WHERE l.compensation_min IS NOT NULL OR l.compensation_max IS NOT NULL)::int AS salary_extracted
      FROM ${from} WHERE ${where}`, [...values, LISTING_CLASSIFICATION_VERSION]),
    pool.query(`SELECT l.id, l.title, l.provider, l.company_name, e.id AS employer_id, e.name AS employer_name, l.location, l.remote_mode, l.job_category, l.primary_specialty, l.engineering_specialties, l.technologies, l.compensation_min, l.compensation_max, l.compensation_currency, l.compensation_period, l.application_url, l.original_url, l.published_at, l.first_observed_at
      FROM ${from} WHERE ${where} ORDER BY ${orderBy} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset])
  ]);
  return {
    filters: query,
    totals: totals.rows[0],
    facets: {
      categories: categories.rows,
      specialties: specialties.rows,
      technologies: technologies.rows,
      providers: providersResult.rows,
      workModes: workModesResult.rows,
      employmentTypes: employmentTypes.rows,
      seniority: seniority.rows,
      regions: regions.rows,
      countries: countries.rows,
      employers: employers.rows
    },
    dataQuality: quality.rows[0],
    listings: listings.rows,
    pagination: { limit, offset, total: Number(totals.rows[0]?.active_listings || 0) }
  };
}

export async function getMarketCurrent(query: MarketQuery, dimension = 'category') {
  const safeDimension = ['category', 'specialty', 'technology', 'region', 'country'].includes(dimension) ? dimension : 'category';
  const values: unknown[] = [];
  const where = marketWhere(query, values);
  const from = `job_listings l JOIN job_boards b ON b.id=l.board_id JOIN employers e ON e.id=b.employer_id`;
  const dimensions: Record<string, { value: string; join: string }> = {
    category: { value: `COALESCE(NULLIF(l.job_category,''),'unknown')`, join: '' },
    specialty: { value: 'facet.value', join: `CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.engineering_specialties,'[]'::jsonb)) AS facet(value)` },
    technology: { value: 'facet.value', join: `CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(l.technologies,'[]'::jsonb)) AS facet(value)` },
    region: { value: `COALESCE(facet.value,'unknown')`, join: `LEFT JOIN LATERAL jsonb_array_elements_text(COALESCE(l.location_signals->'regions','[]'::jsonb)) AS facet(value) ON TRUE` },
    country: { value: `COALESCE(facet.value,'unknown')`, join: `LEFT JOIN LATERAL jsonb_array_elements_text(COALESCE(l.location_signals->'countries','[]'::jsonb)) AS facet(value) ON TRUE` }
  };
  const selected = dimensions[safeDimension];
  const [result, totals] = await Promise.all([
    pool.query(`SELECT ${selected.value} AS dimension_value,
        count(*)::int AS active_listings, count(DISTINCT e.id)::int AS employers,
        count(*) FILTER (WHERE l.first_observed_at >= now() - interval '7 days')::int AS new_listings,
        count(*) FILTER (WHERE l.remote_mode='remote')::int AS remote_listings,
        count(*) FILTER (WHERE l.employment_type ILIKE '%contract%' OR l.employment_type ILIKE '%freelance%')::int AS contract_listings
      FROM ${from} ${selected.join} WHERE ${where} GROUP BY ${selected.value} ORDER BY active_listings DESC, dimension_value`, values),
    pool.query(`SELECT count(*)::int AS active_listings, count(DISTINCT e.id)::int AS employers,
        count(*) FILTER (WHERE l.first_observed_at >= now() - interval '7 days')::int AS new_listings,
        count(*) FILTER (WHERE l.remote_mode='remote')::int AS remote_listings,
        count(*) FILTER (WHERE l.employment_type ILIKE '%contract%' OR l.employment_type ILIKE '%freelance%')::int AS contract_listings
      FROM ${from} WHERE ${where}`, values)
  ]);
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const total = Number(totals.rows[0]?.active_listings || 0);
  const rows = result.rows.map((row) => ({
    snapshot_date: snapshotDate,
    dimension_value: row.dimension_value,
    active_listings: Number(row.active_listings || 0),
    employers: Number(row.employers || 0),
    new_listings: Number(row.new_listings || 0),
    removed_listings: 0,
    remote_listings: Number(row.remote_listings || 0),
    contract_listings: Number(row.contract_listings || 0),
    active_share: total ? Number(row.active_listings || 0) / total : 0,
    new_share: Number(totals.rows[0]?.new_listings || 0) ? Number(row.new_listings || 0) / Number(totals.rows[0].new_listings) : 0,
    share_delta: 0,
    active_delta: 0,
    prior_active_listings: 0
  }));
  return {
    from: snapshotDate, to: snapshotDate, cohort: 'current', dimension: safeDimension, granularity: 'day',
    summary: {
      active_listings: total, new_listings: Number(totals.rows[0]?.new_listings || 0), removed_listings: 0,
      employers: Number(totals.rows[0]?.employers || 0), remote_listings: Number(totals.rows[0]?.remote_listings || 0), contract_listings: Number(totals.rows[0]?.contract_listings || 0),
      remote_share: total ? Number(totals.rows[0]?.remote_listings || 0) / total : 0, contract_share: total ? Number(totals.rows[0]?.contract_listings || 0) / total : 0,
      prior_active_listings: 0, prior_new_listings: 0, active_delta: 0
    },
    coverage: { current: null, previous: null, snapshots: 1, monitored_boards: 0, stable_boards: 0, monitored_employers: Number(totals.rows[0]?.employers || 0), stable_employers: 0, newly_discovered_boards: 0, coverage_note: 'Current filtered view; historical snapshots are not filtered.' },
    series: rows, total_series: [{ snapshot_date: snapshotDate, active_listings: total }], rankings: rows, signals: []
  };
}
