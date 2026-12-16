import type { AtsProvider, JobBoard, NormalizedJobListing, WorkMode } from '../types.js';
import { config } from '../config.js';

export interface AtsAdapter {
  provider: AtsProvider;
  fetch(board: Pick<JobBoard, 'boardIdentifier'>): Promise<NormalizedJobListing[]>;
}

const userAgent = 'hiring-signal-discovery-listings/0.1';

function date(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value < 10_000_000_000 ? value * 1000 : value);
  if (typeof value === 'string' && value.trim()) { const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? null : parsed; }
  return null;
}

export function stripListingHtml(value: string): string {
  return value.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&rsquo;/gi, "'").replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]*>/g, ' ').replace(/\s+\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function workMode(text: string, explicit?: unknown): WorkMode {
  const value = String(explicit ?? '').toLowerCase();
  if (value.includes('hybrid')) return 'hybrid';
  if (value.includes('remote')) return 'remote';
  if (value.includes('on-site') || value.includes('onsite') || value.includes('office')) return 'onsite';
  const hybrid = /\bhybrid\b/i.test(text);
  const remote = /\bremote|distributed|work from anywhere\b/i.test(text);
  const onsite = /\bon[- ]?site|in[- ]office|office[- ]based\b/i.test(text);
  return hybrid || (remote && onsite) ? 'hybrid' : remote ? 'remote' : onsite ? 'onsite' : 'unknown';
}

function stringValue(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }

function hasJobDescription(value: Record<string, unknown>): boolean {
  const description = stringValue(value.descriptionHtml || value.description || value.full_description || value.jobDescription || value.content || value.descriptionText || value.Job_Description);
  return Boolean(description && stripListingHtml(description));
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, concurrency)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]!);
    }
  }));
  return results;
}

export type NormalizedCompensation = { min?: number; max?: number; currency?: string; period?: string; estimated?: boolean; description?: string };

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[$€£¥₹₩₫₱,\s]/g, '').trim();
  if (!cleaned) return undefined;
  const multiplier = /k$/i.test(cleaned) ? 1_000 : /m$/i.test(cleaned) ? 1_000_000 : 1;
  const parsed = Number(cleaned.replace(/[km]$/i, '')) * multiplier;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseCompensationText(value: string): NormalizedCompensation {
  const numbers = [...value.matchAll(/(?:[$€£¥₹₩₫₱]\s*)?(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)/g)].map((match) => numericValue(match[1])).filter((number): number is number => number !== undefined);
  const symbol = value.match(/[$€£¥₹₩₫₱]/)?.[0];
  const currency = value.match(/\b(USD|EUR|GBP|CAD|AUD|SGD|HKD|TWD|JPY|CNY|INR|KRW|VND|PHP)\b/i)?.[1]?.toUpperCase() || ({ '$': 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR', '₩': 'KRW', '₫': 'VND', '₱': 'PHP' }[symbol ?? ''] ?? symbol ?? '');
  const period = value.match(/\b(hour|hourly|day|daily|week|weekly|month|monthly|year|yearly|yr|annual|annually|annum)\b/i)?.[1]?.toLowerCase();
  return { min: numbers[0], max: numbers[1] ?? numbers[0], currency: currency || undefined, period, estimated: /estimate|predicted/i.test(value), description: value };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function compensationRecords(source: Record<string, unknown>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const visited = new Set<object>();
  const visit = (value: unknown, depth: number) => {
    if (Array.isArray(value)) {
      if (depth > 3) return;
      for (const item of value) visit(item, depth);
      return;
    }
    const current = record(value);
    if (!current || visited.has(current) || depth > 3) return;
    visited.add(current);
    records.push(current);
    for (const key of ['range', 'salary', 'salaryRange', 'compensation', 'compensationTier', 'compensationTiers', 'summaryComponents', 'components', 'amount', 'annual', 'hourly']) visit(current[key], depth + 1);
  };
  visit(source, 0);
  return records;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === 'true';
  return undefined;
}

function hasCompensation(value: NormalizedCompensation): boolean {
  return value.min !== undefined || value.max !== undefined || Boolean(value.currency) || Boolean(value.description);
}

function hasNumericCompensation(value: NormalizedCompensation): boolean {
  return value.min !== undefined || value.max !== undefined;
}

function extractCompensationFromPlainText(value: string): NormalizedCompensation {
  const text = value.replace(/[ \t]+/g, ' ').trim();
  if (!text) return {};
  const fragments = text.split(/(?<=[.!?;])\s+|\n+/).map((fragment) => fragment.trim()).filter((fragment) => {
    const salaryCue = /\b(salary|compensation|pay(?:\s+range)?|base(?:\s+pay|\s+salary)?|cash\s+range|total\s+cash|target\s+earnings?)\b/i.test(fragment);
    const explicitAmount = /[$€£¥₹₩₫₱]\s*\d|\b\d[\d,]*(?:\.\d+)?\s*[kKmM]?\s*(?:USD|EUR|GBP|CAD|AUD|SGD|HKD|TWD|JPY|CNY|INR|KRW|VND|PHP)\b/i.test(fragment);
    const annualRange = /\d[\d,]*(?:\.\d+)?\s*[kKmM]?\s*(?:-|–|—|to)\s*\d[\d,]*(?:\.\d+)?\s*[kKmM]?\s*(?:per\s+)?(?:hour|day|week|month|year|yr|annum|annual)/i.test(fragment);
    return (salaryCue || explicitAmount || annualRange) && /\d/.test(fragment);
  });
  for (const fragment of fragments) {
    const parsed = parseCompensationText(fragment);
    if (parsed.min !== undefined || parsed.max !== undefined) return parsed;
  }
  return {};
}

/** Extract only salary-like fragments, avoiding unrelated numbers in job descriptions. */
export function extractCompensationFromText(value: string): NormalizedCompensation {
  return extractCompensationFromPlainText(stripListingHtml(value));
}

export function normalizeCompensation(value: unknown): NormalizedCompensation {
  if (typeof value === 'string') return parseCompensationText(value);
  if (!value || typeof value !== 'object') return {};
  const source = value as Record<string, unknown>;
  const records = compensationRecords(source);
  const description = records.map((item) => ['description', 'summary', 'salaryDescription', 'salaryDescriptionHtml', 'compensationDescription', 'scrapeableCompensationSalarySummary', 'compensationTierSummary', 'tierSummary', 'salary', 'salaryRange'].map((key) => stringValue(item[key])).find(Boolean)).find(Boolean) ?? '';
  const parsed = description ? parseCompensationText(description) : {};
  const minimum = ['min', 'minimum', 'salary_min', 'minSalary', 'minimumSalary', 'minAmount', 'minimumAmount', 'minValue'];
  const maximum = ['max', 'maximum', 'salary_max', 'maxSalary', 'maximumSalary', 'maxAmount', 'maximumAmount', 'maxValue'];
  const findNumber = (keys: string[]) => records.map((item) => keys.map((key) => numericValue(item[key])).find((number) => number !== undefined)).find((number): number is number => number !== undefined);
  const min = findNumber(minimum) ?? parsed.min;
  const max = findNumber(maximum) ?? parsed.max;
  const currency = records.map((item) => stringValue(item.currency || item.currencyCode || item.currency_code)).find(Boolean) || parsed.currency;
  const period = records.map((item) => stringValue(item.period || item.interval || item.payPeriod || item.frequency)).find(Boolean) || parsed.period;
  const estimated = records.map((item) => booleanValue(item.estimated ?? item.isEstimated ?? item.salary_is_predicted)).find((value): value is boolean => value !== undefined) ?? parsed.estimated;
  return { min, max, currency: currency || undefined, period: period || undefined, estimated, description: description || undefined };
}

export function compensationForAts(provider: AtsProvider, raw: unknown, description: string): NormalizedCompensation {
  const source = record(raw) ?? {};
  if (provider === 'adzuna') {
    const normalized = normalizeCompensation({ min: source.salary_min, max: source.salary_max, currency: source.salary_currency, estimated: source.salary_is_predicted });
    if (hasNumericCompensation(normalized)) return normalized;
  }
  const keys = provider === 'greenhouse'
    ? ['compensation', 'salary', 'salary_range', 'salaryRange', 'pay_range']
    : provider === 'ashby'
      ? ['compensation', 'compensationTierSummary', 'compensationTier', 'salaryRange', 'salary']
      : provider === 'lever'
        ? ['salaryRange', 'salaryDescription', 'salaryDescriptionHtml', 'compensation', 'salary']
        : provider === 'remotive'
          ? ['salary', 'compensation']
          : provider === 'bamboohr'
            ? ['compensation', 'salary']
          : ['salary'];
  let descriptive: NormalizedCompensation | undefined;
  for (const key of keys) {
    const normalized = normalizeCompensation(source[key]);
    if (hasNumericCompensation(normalized)) return normalized;
    if (!descriptive && hasCompensation(normalized)) descriptive = normalized;
  }
  const extracted = extractCompensationFromPlainText(description);
  return hasNumericCompensation(extracted) ? extracted : descriptive ?? {};
}

function locations(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => typeof item === 'string' ? [item] : item && typeof item === 'object' ? [stringValue((item as { location?: unknown }).location)] : []).filter(Boolean);
  return value && typeof value === 'object' ? [stringValue((value as { name?: unknown }).name)].filter(Boolean) : [stringValue(value)].filter(Boolean);
}

async function json(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, headers: { Accept: 'application/json', 'User-Agent': userAgent, ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`ATS request returned HTTP ${response.status}`);
  try { return await response.json(); }
  catch (error) {
    if (response.redirected) throw new Error(`ATS request returned HTTP 302 after redirect to ${response.url}: response was not JSON`);
    throw error;
  }
}

export function parseGreenhouseJobs(payload: unknown): NormalizedJobListing[] {
  const jobs = Array.isArray((payload as { jobs?: unknown[] })?.jobs) ? (payload as { jobs: Record<string, unknown>[] }).jobs : [];
  return jobs.filter((job) => job.id != null && stringValue(job.title)).map((job) => {
    const html = stringValue(job.content);
    const location = stringValue((job.location as { name?: unknown } | undefined)?.name ?? job.location);
    const offices = Array.isArray(job.offices) ? job.offices.flatMap((office) => [stringValue((office as { location?: unknown }).location), stringValue((office as { name?: unknown }).name)]).filter(Boolean) : [];
    const description = stripListingHtml(html);
    const customFields = Array.isArray(job.custom_fields) ? job.custom_fields : [];
    const seniority = customFields.map((field) => record(field)).find((field) => /seniority|experience level|job level/i.test(stringValue(field?.name || field?.label)));
    return { providerJobId: String(job.id), title: stringValue(job.title), descriptionHtml: html, description, department: Array.isArray(job.departments) ? job.departments.map((item) => stringValue((item as { name?: unknown }).name)).filter(Boolean).join(', ') : '', seniority: stringValue(seniority?.value || seniority?.value_name), location, secondaryLocations: [...new Set(offices.filter((item) => item !== location))], remoteMode: workMode([location, description].join('\n')), compensation: compensationForAts('greenhouse', job, description), applicationUrl: stringValue(job.absolute_url), originalUrl: stringValue(job.absolute_url), publishedAt: date(job.first_published), updatedAt: date(job.updated_at), raw: job };
  });
}

export function parseAshbyJobs(payload: unknown): NormalizedJobListing[] {
  const jobs = Array.isArray((payload as { jobs?: unknown[] })?.jobs) ? (payload as { jobs: Record<string, unknown>[] }).jobs : [];
  return jobs.filter((job) => stringValue(job.jobUrl || job.applyUrl) && stringValue(job.title)).map((job) => {
    const secondary = Array.isArray(job.secondaryLocations) ? job.secondaryLocations.flatMap((item) => [stringValue(item), stringValue((item as { location?: unknown }).location)]).filter(Boolean) : [];
    const location = stringValue(job.location);
    const description = stripListingHtml(stringValue(job.description || job.descriptionHtml || job.body));
    return { providerJobId: String(job.id || job.jobUrl || job.applyUrl), title: stringValue(job.title), descriptionHtml: stringValue(job.descriptionHtml || job.description), description, department: stringValue(job.department), team: stringValue(job.team), location, secondaryLocations: [...new Set(secondary.filter((item) => item !== location))], remoteMode: workMode([location, description].join('\n'), job.isRemote ? 'remote' : job.workplaceType), employmentType: stringValue(job.employmentType || job.employmentStatus), compensation: compensationForAts('ashby', job, description), applicationUrl: stringValue(job.applyUrl || job.jobUrl), originalUrl: stringValue(job.jobUrl || job.applyUrl), publishedAt: date(job.publishedAt || job.published_at), updatedAt: date(job.updatedAt || job.updated_at), raw: job };
  });
}

export function parseLeverJobs(payload: unknown): NormalizedJobListing[] {
  const jobs = Array.isArray(payload) ? payload as Record<string, unknown>[] : Array.isArray((payload as { data?: unknown[] })?.data) ? (payload as { data: Record<string, unknown>[] }).data : [];
  return jobs.filter((job) => stringValue(job.id) && stringValue(job.text)).map((job) => {
    const categories = (job.categories ?? {}) as Record<string, unknown>;
    const descriptionHtml = stringValue(job.description || job.descriptionHtml || job.descriptionBody);
    const description = stripListingHtml(stringValue(job.descriptionPlain || descriptionHtml));
    const location = stringValue(categories.location || job.location);
    return { providerJobId: String(job.id), title: stringValue(job.text), descriptionHtml, description, department: stringValue(categories.department), team: stringValue(categories.team), location, remoteMode: workMode([location, description].join('\n'), job.workplaceType), employmentType: stringValue(categories.commitment || job.commitment), seniority: stringValue(categories.level), compensation: compensationForAts('lever', job, description), applicationUrl: stringValue(job.applyUrl || (job.urls as { apply?: unknown } | undefined)?.apply), originalUrl: stringValue(job.hostedUrl || (job.urls as { show?: unknown } | undefined)?.show), publishedAt: date(job.createdAt), updatedAt: date(job.updatedAt), raw: job };
  });
}

export function parseRemotiveJobs(payload: unknown): NormalizedJobListing[] {
  const jobs = Array.isArray((payload as { jobs?: unknown[] })?.jobs) ? (payload as { jobs: Record<string, unknown>[] }).jobs : [];
  return jobs.filter((job) => job.id != null && stringValue(job.title) && stringValue(job.url)).map((job) => {
    const location = stringValue(job.candidate_required_location);
    const description = stripListingHtml(stringValue(job.description));
    return { providerJobId: String(job.id), companyName: stringValue(job.company_name), title: stringValue(job.title), descriptionHtml: stringValue(job.description), description, department: stringValue(job.category), secondaryLocations: Array.isArray(job.tags) ? job.tags.map(stringValue).filter(Boolean) : [], location, geographicRestrictions: location ? [location] : [], remoteMode: 'remote', employmentType: stringValue(job.job_type), compensation: compensationForAts('remotive', job, description), applicationUrl: stringValue(job.url), originalUrl: stringValue(job.url), publishedAt: date(job.publication_date), updatedAt: date(job.publication_date), raw: job };
  });
}

export function parseAdzunaJobs(payload: unknown): NormalizedJobListing[] {
  const jobs = Array.isArray((payload as { results?: unknown[] })?.results) ? (payload as { results: Record<string, unknown>[] }).results : [];
  return jobs.filter((job) => stringValue(job.id) && stringValue(job.title) && stringValue(job.redirect_url)).map((job) => {
    const location = stringValue((job.location as { display_name?: unknown } | undefined)?.display_name ?? job.location);
    const company = stringValue((job.company as { display_name?: unknown } | undefined)?.display_name ?? job.company);
    const salary = { min: job.salary_min, max: job.salary_max, currency: job.salary_currency, period: job.salary_is_predicted ? 'estimated' : undefined };
    const description = stripListingHtml(stringValue(job.description));
    return { providerJobId: String(job.id), companyName: company, title: stringValue(job.title), descriptionHtml: stringValue(job.description), description, department: stringValue((job.category as { label?: unknown } | undefined)?.label), location, geographicRestrictions: location ? [location] : [], remoteMode: workMode([location, description].join('\n')), employmentType: [stringValue(job.contract_time), stringValue(job.contract_type)].filter(Boolean).join(' · '), compensation: compensationForAts('adzuna', job, description), applicationUrl: stringValue(job.redirect_url), originalUrl: stringValue(job.redirect_url), publishedAt: date(job.created), updatedAt: date(job.created), raw: job };
  });
}

export class GreenhouseAdapter implements AtsAdapter {
  readonly provider = 'greenhouse' as const;
  async fetch(board: JobBoard) { return parseGreenhouseJobs(await json(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.boardIdentifier)}/jobs?content=true`)); }
}

export class AshbyAdapter implements AtsAdapter {
  readonly provider = 'ashby' as const;
  async fetch(board: JobBoard) { return parseAshbyJobs(await json(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board.boardIdentifier)}?includeCompensation=true`)); }
}

export class LeverAdapter implements AtsAdapter {
  readonly provider = 'lever' as const;
  async fetch(board: JobBoard) {
    const base = board.boardIdentifier.includes('/') ? board.boardIdentifier : board.boardIdentifier;
    return parseLeverJobs(await json(`https://api.lever.co/v0/postings/${encodeURIComponent(base)}?mode=json`));
  }
}

function objects(value: unknown): Record<string, unknown>[] { return Array.isArray(value) ? value.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []; }
function mapped(value: Record<string, unknown>, provider: AtsProvider): NormalizedJobListing {
  const html = stringValue(value.descriptionHtml || value.description || value.jobDescription || value.content || value.descriptionText);
  const description = stripListingHtml(html);
  const loc = record(value.location); const location = stringValue(value.locationText || value.locationName || value.city || loc?.name || [loc?.city, loc?.state, loc?.province, loc?.addressCountry].filter(Boolean).join(', ') || value.location);
  const url = stringValue(value.applyUrl || value.applicationUrl || value.jobUrl || value.url || value.externalPath || value.absolute_url || value.career_page_url);
  const id = value.id || value.jobId || value.requisitionId || value.externalPath || value.shortcode || value.hash || url;
  const title = value.title || value.name || value.jobTitle || value.position_name || value.Posting_Title || value.Job_Opening_Name;
  const seniority = stringValue(value.seniority || value.level || value.experience || value.experienceLevel || value.experience_level || value.minimumExperience || value.minimum_experience || value.Work_Experience);
  return { providerJobId: String(id), companyName: stringValue(value.companyName || value.company || value.organizationName), title: stringValue(title), descriptionHtml: html, description, department: stringValue(value.department || value.departmentLabel || value.category || value.departmentName), team: stringValue(value.team), location, secondaryLocations: [], remoteMode: workMode([location, description].join('\n'), value.workplaceType || value.remoteType || (value.telecommuting ? 'remote' : undefined)), employmentType: stringValue(value.employmentType || value.employmentStatusLabel || value.type || value.timeType || value.employment_type || value.Job_Type), seniority, compensation: compensationForAts(provider, value, description), applicationUrl: url, originalUrl: stringValue(value.jobUrl || value.url || value.externalPath || url), publishedAt: date(value.publishedAt || value.postedOn || value.datePosted || value.createdAt || value.first_published || value.postingDate || value.published_on || value.Date_Opened), updatedAt: date(value.updatedAt || value.modifiedAt || value.updated_at), raw: value };
}

function decodeXmlText(value: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([\da-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(parseInt(decimal, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, entity: string) => entities[entity.toLowerCase()] ?? match);
}

function xmlField(source: string, name: string): string {
  const match = source.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`, 'i'));
  return match ? decodeXmlText(match[1].trim()) : '';
}

export function parseJazzHrFeed(feed: string): NormalizedJobListing[] | null {
  if (!/<jobs(?:\s[^>]*)?>/i.test(feed)) return null;
  const jobs = [...feed.matchAll(/<job(?:\s[^>]*)?>([\s\S]*?)<\/job\s*>/gi)].map(([, source]) => {
    const city = xmlField(source, 'city');
    const state = xmlField(source, 'state');
    const country = xmlField(source, 'country');
    const url = xmlField(source, 'url');
    return mapped({
      id: xmlField(source, 'id'),
      title: xmlField(source, 'title'),
      description: xmlField(source, 'description'),
      department: xmlField(source, 'department'),
      location: [city, state, country].filter(Boolean).join(', '),
      employmentType: xmlField(source, 'type'),
      seniority: xmlField(source, 'experience'),
      jobUrl: url,
      applicationUrl: url,
      companyName: xmlField(source, 'company'),
    }, 'jazzhr');
  });
  return jobs.filter((job) => job.title && job.providerJobId);
}

function htmlJobs(html: string): Record<string, unknown>[] {
  const sf = /jobDisplayShell/i.test(html) ? html : '';
  if (sf) {
    const pick = (patterns: RegExp[]) => { for (const pattern of patterns) { const found = sf.match(pattern)?.[1]; if (found) return found.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/\s+/g, ' ').trim(); } return ''; };
    const title = pick([/<[^>]+class=["'][^"']*(?:jobTitle|job-title)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i, /<h1[^>]*>([\s\S]*?)<\/h1>/i]);
    const description = pick([/<[^>]+class=["'][^"']*(?:jobDescription|job-description)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i]);
    const location = pick([/<[^>]+class=["'][^"']*(?:jobLocation|job-location)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i]);
    const url = sf.match(/href=["']([^"']*(?:job|apply)[^"']*)["']/i)?.[1] || '';
    if (title) return [{ id: url || title, title, description, location, jobUrl: url }];
  }
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { const parsed = JSON.parse(match[1]); const items = Array.isArray(parsed) ? parsed : [parsed]; const jobs = items.flatMap((item) => item?.['@type'] === 'JobPosting' ? [item] : Array.isArray(item?.['@graph']) ? item['@graph'].filter((entry: Record<string, unknown>) => entry?.['@type'] === 'JobPosting') : []); if (jobs.length) return objects(jobs).map((job) => { const hiringOrganization = record(job.hiringOrganization); const jobLocation = record(Array.isArray(job.jobLocation) ? job.jobLocation[0] : job.jobLocation); const address = record(jobLocation?.address); const baseSalary = record(job.baseSalary); return { ...job, id: record(job.identifier)?.value || job.url, title: job.title, description: job.description, companyName: hiringOrganization?.name, location: [address?.addressLocality, address?.addressRegion, address?.addressCountry].filter(Boolean).join(', '), jobUrl: job.url, applicationUrl: job.url, publishedAt: job.datePosted, employmentType: Array.isArray(job.employmentType) ? job.employmentType.join(', ') : job.employmentType, ...(baseSalary ? { compensation: baseSalary } : {}) }; }); } catch {}
  }
  const zoho = html.match(/id=["']jobs["'][^>]*value=["']([^"']*)["']/i)?.[1];
  if (zoho) { try { return objects(JSON.parse(zoho.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'))); } catch {} }
  const matches = [...html.matchAll(/(?:jobs|jobPostings|openings)\s*=\s*(?:JSON\.parse\()?['"]([^'"]+)['"]/gi)];
  for (const match of matches) { try { const parsed = JSON.parse(match[1].replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\'/g, "'")); if (Array.isArray(parsed)) return objects(parsed); } catch {} }
  return [];
}
export function parseAdditionalJobs(provider: AtsProvider, payload: unknown): NormalizedJobListing[] {
  const root = record(payload); let rows: Record<string, unknown>[] = [];
  if (typeof payload === 'string') rows = htmlJobs(payload);
  else if (provider === 'workday') rows = objects(root?.jobPostings).map((j) => ({ ...j, id: j.externalPath || j.jobReqId, title: j.title, description: j.jobDescription, location: j.location, jobUrl: j.externalUrl || j.externalPath, employmentType: j.timeType, postedOn: j.startDate }));
  else if (provider === 'zoho_recruit') rows = objects(root?.data || root?.jobs).map((j) => ({ ...j, id: j.id || j.Job_Opening_ID, title: j.Posting_Title || j.Job_Opening_Name, description: j.Job_Description, location: [j.City, j.State, j.Country].filter(Boolean).join(', '), jobUrl: j.$url || j.url || j.Job_Url, employmentType: j.Job_Type, seniority: j.Work_Experience, remoteType: j.Remote_Job, postedOn: j.Date_Opened, compensation: j.Salary }));
  else if (provider === 'manatal') rows = objects(root?.results || root?.jobs || root?.data);
  else if (provider === 'workable') rows = objects(root?.jobs || root?.results || root?.jobListings);
  else if (provider === 'bamboohr') rows = objects(root?.result || root?.jobs).map((j) => ({ ...j, title:j.jobOpeningName || j.title, description:j.description || j.jobDescription, location:j.location || j.city, id:j.id || j.jobId }));
  else rows = objects(root?.jobs || root?.results || root?.data);
  return rows.map((row) => mapped(row, provider)).filter((job) => job.title && job.providerJobId);
}
async function text(url: string, init?: RequestInit): Promise<string> { const response = await fetch(url, { headers: { 'User-Agent': userAgent, Accept: 'application/json,text/html' }, signal: AbortSignal.timeout(30_000), ...init }); if (!response.ok) throw new Error(`ATS request returned HTTP ${response.status}`); return response.text(); }
export class AdditionalAdapter implements AtsAdapter {
  constructor(readonly provider: AtsProvider) {}
  async fetch(board: Pick<JobBoard, 'boardIdentifier'>) {
    const id = board.boardIdentifier;
    if (this.provider === 'workday') {
      const [host, tenant, site] = id.split('|'); const base = `https://${host}/wday/cxs/${tenant}/${site}`; const all: NormalizedJobListing[] = [];
      for (let offset = 0; offset < 2000; offset += 20) {
        const response = await json(`${base}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText: '' }) });
        const rawRows = objects(record(response)?.jobPostings);
        const rows = await Promise.all(rawRows.map(async (job) => {
          const path = stringValue(job.externalPath);
          let info: Record<string, unknown> = {};
          if (path && !hasJobDescription(job)) { try { info = record(await json(`${base}${path.startsWith('/') ? path : `/${path}`}`))?.jobPostingInfo as Record<string, unknown> ?? {}; } catch {} }
          return mapped({ ...job, ...info, id: job.externalPath || job.jobReqId, title: info.title || job.title, description: info.jobDescription || job.jobDescription, location: info.location || job.locationsText || job.location, jobUrl: info.externalUrl || `https://${host}${path}`, employmentType: info.timeType || job.timeType, postedOn: info.startDate || job.postedOn }, this.provider);
        }));
        all.push(...rows.filter((job) => job.title && job.providerJobId)); if (rawRows.length < 20) break;
      }
      return all;
    }
    if (this.provider === 'workable') {
      const accountUrl = `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(id)}`;
      const account = record(await json(accountUrl));
      const summaryJobs = objects(account?.jobs);
      let jobs = summaryJobs;
      if (summaryJobs.length && summaryJobs.some((job) => !hasJobDescription(job))) {
        try {
          const detailedAccount = record(await json(`${accountUrl}?details=true`));
          const detailedJobs = objects(detailedAccount?.jobs);
          const byShortcode = new Map<string, Record<string, unknown>>(detailedJobs.map((job) => [stringValue(job.shortcode || job.code), job]));
          jobs = summaryJobs.map((job) => {
            if (hasJobDescription(job)) return job;
            const details = byShortcode.get(stringValue(job.shortcode || job.code));
            return details ? { ...job, ...details } : job;
          });
        } catch {}
      }
      const companyName = stringValue(account?.name);
      const normalized = jobs.map((job) => ({ ...job, description: job.description || job.full_description, companyName: job.companyName || companyName, applicationUrl: job.application_url || job.applicationUrl, jobUrl: job.url || job.jobUrl, locationText: [job.city, job.state, job.country].filter(Boolean).join(', '), postedOn: job.published_on || job.posted_on }));
      return parseAdditionalJobs(this.provider, { jobs: normalized });
    }
    if (this.provider === 'bamboohr') {
      const result = await json(`https://${encodeURIComponent(id)}.bamboohr.com/careers/list`);
      const root = record(result);
      const rows = objects(root?.result);
      const details = await Promise.all(rows.map(async (job) => {
        if (hasJobDescription(job) || job.id == null) return job;
        try {
          const detailRoot = await json(`https://${encodeURIComponent(id)}.bamboohr.com/careers/${encodeURIComponent(String(job.id))}/detail`);
          const detail = record(record(record(detailRoot)?.result)?.jobOpening) ?? {};
          return { ...job, ...detail, id: job.id, title: detail.jobOpeningName || job.jobOpeningName || job.title, description: detail.description || job.description, location: detail.location || job.location, department: detail.departmentLabel || job.departmentLabel, employmentType: detail.employmentStatusLabel || job.employmentStatusLabel, compensation: detail.compensation, datePosted: detail.datePosted, jobUrl: detail.jobOpeningShareUrl || `https://${id}.bamboohr.com/careers/${job.id}` };
        } catch { return job; }
      }));
      return details.map((job) => mapped(job, this.provider)).filter((job) => job.title && job.providerJobId);
    }
    if (this.provider === 'manatal') { const rows: Record<string,unknown>[]=[]; for(let page=1;page<=100;page++){ const data=record(await json(`https://api.manatal.com/open/v3/career-page/${encodeURIComponent(id)}/jobs/?page=${page}&page_size=100`)); const items=objects(data?.results); rows.push(...items); if(!data?.next||!items.length) break; } return rows.map((j)=>{ const hash=stringValue(j.hash); const jobUrl=stringValue(j.career_page_url) || (hash ? `https://www.careers-page.com/${encodeURIComponent(id)}/job/${encodeURIComponent(hash)}` : ''); return mapped({ ...j, id:j.id||hash, title:j.position_name, jobUrl, description:j.description, location:j.location_display||[j.city,j.state,j.country].filter(Boolean).join(', '), employmentType:j.contract_details, remoteType:j.is_remote ? 'remote' : undefined },this.provider); }).filter((j)=>j.title&&j.providerJobId); }
    if (this.provider === 'zoho_recruit') {
      const host = id.startsWith('http') ? new URL(id).host : id;
      const pageName = 'Careers';
      const apiUrl = `https://${host}/recruit/v2/public/Job_Openings?pagename=${encodeURIComponent(pageName)}`;
      let response: Record<string, unknown>;
      try { response = record(await json(apiUrl)) ?? {}; }
      catch { return parseAdditionalJobs(this.provider, await text(`https://${host}/jobs/${pageName}`)); }
      const jobs = objects(response.data || response.jobs);
      let detailFailures = 0;
      const enriched = await mapWithConcurrency(jobs, 6, async (job) => {
        if (hasJobDescription(job) || job.id == null) return job;
        try {
          const detailResponse = record(await json(`https://${host}/recruit/v2/public/Job_Openings/${encodeURIComponent(String(job.id))}?pagename=${encodeURIComponent(pageName)}`));
          const detail = objects(detailResponse?.data)[0] ?? record(detailResponse?.data) ?? {};
          if (!hasJobDescription(detail)) detailFailures++;
          return { ...job, ...detail };
        } catch { detailFailures++; return job; }
      });
      if (detailFailures) console.warn(`[worker] Zoho Recruit ${host}: detail lookup failed or returned no description for ${detailFailures}/${jobs.filter((job) => !hasJobDescription(job)).length} job(s)`);
      return parseAdditionalJobs(this.provider, { data: enriched });
    }
    if (this.provider === 'successfactors') return parseAdditionalJobs(this.provider, await text(id));
    if (this.provider === 'jazzhr') {
      const host = id.startsWith('http') ? new URL(id).host : id;
      const slug = host.replace(/\.applytojob\.com$/i, '').split('.')[0];
      try {
        const feed = await text(`https://app.jazz.co/feeds/export/jobs/${encodeURIComponent(slug)}`);
        const jobs = parseJazzHrFeed(feed);
        if (jobs) return jobs;
      } catch {}
      return parseAdditionalJobs(this.provider, await text(`https://${host}/apply`));
    }
    return [];
  }
}

export class RemotiveAdapter implements AtsAdapter {
  readonly provider = 'remotive' as const;
  async fetch(board: JobBoard) { return parseRemotiveJobs(await json(`https://remotive.com/api/remote-jobs?limit=100`)); }
}

export class AdzunaAdapter implements AtsAdapter {
  readonly provider = 'adzuna' as const;
  async fetch(board: JobBoard) {
    if (!config.adzunaAppId || !config.adzunaAppKey) throw new Error('ADZUNA_APP_ID and ADZUNA_APP_KEY are required');
    const params = new URLSearchParams({ app_id: config.adzunaAppId, app_key: config.adzunaAppKey, results_per_page: '100', what: config.adzunaQuery, 'content-type': 'application/json' });
    if (config.adzunaWhere) params.set('where', config.adzunaWhere);
    return parseAdzunaJobs(await json(`https://api.adzuna.com/v1/api/jobs/${encodeURIComponent(board.boardIdentifier)}/search/1?${params}`));
  }
}

function xmlText(value: string): string { return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim(); }
export class LinkedInAdapter implements AtsAdapter {
  readonly provider = 'linkedin' as const;
  async fetch(board: Pick<JobBoard, 'boardIdentifier'>) {
    const query = JSON.parse(board.boardIdentifier) as { keywords: string; jobTypes?: string; experienceLevels?: string; routeParams?: string };
    const route = `/linkedin/jobs/${query.jobTypes || 'all'}/${query.experienceLevels || 'all'}/${encodeURIComponent(query.keywords)}${query.routeParams ? `/${query.routeParams}` : ''}`;
    const base = config.rsshubBaseUrl;
    const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`RSSHub LinkedIn route returned HTTP ${response.status}`);
    const xml = await response.text();
    return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([_, item]) => {
      const field = (name: string) => xmlText(item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] || '');
      const link = field('link'); const title = field('title'); const description = field('description');
      const dateValue = field('pubDate'); const publishedAt = dateValue ? new Date(dateValue) : null;
      const companyName = title.match(/^(.*?) is hiring /)?.[1] || '';
      const companySlug = link.match(/-at-([a-z\d-]+)-(\d+)\/?(?:\?.*)?$/i)?.[1];
      const companyLinkedInUrl = companySlug ? `https://www.linkedin.com/company/${companySlug}/` : '';
      return { providerJobId: link.match(/-(\d+)\/?$/)?.[1] || link, companyName, title: title.replace(/^.*? is hiring /, ''), description, location: description.match(/Location: (.*?)\s*$/)?.[1] || '', remoteMode: workMode(description), applicationUrl: link, originalUrl: link, publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null, updatedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null, raw: { title, description, link, companyLinkedInUrl } };
    }).filter((job) => job.title && job.providerJobId);
  }
}

export function adapterFor(provider: AtsProvider): AtsAdapter { return provider === 'greenhouse' ? new GreenhouseAdapter() : provider === 'ashby' ? new AshbyAdapter() : provider === 'lever' ? new LeverAdapter() : provider === 'remotive' ? new RemotiveAdapter() : provider === 'adzuna' ? new AdzunaAdapter() : provider === 'linkedin' ? new LinkedInAdapter() : new AdditionalAdapter(provider); }

/** Fetch a board through the same provider-specific GET path used by polling. */
export async function fetchAtsBoard(provider: AtsProvider, boardIdentifier: string): Promise<NormalizedJobListing[]> {
  return adapterFor(provider).fetch({ boardIdentifier });
}
