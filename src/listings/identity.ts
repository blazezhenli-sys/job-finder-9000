import type { AtsProvider, NormalizedJobListing } from '../types.js';
import { tinyfishSearch } from './tinyfish.js';

export type IdentityConfidence = 'high' | 'medium' | 'low' | 'unknown';

export type CompanyIdentity = {
  name?: string;
  website?: string;
  domain?: string;
  confidence: IdentityConfidence;
  sources: string[];
  evidence: Record<string, unknown>;
};

// Include hosted-board and vendor-marketing domains. Neither is an employer
// identity, including their CDN/subdomain variants.
const atsDomains = new Set([
  'greenhouse.com', 'greenhouse.io', 'boards.greenhouse.io', 'job-boards.greenhouse.io',
  'ashbyhq.com', 'jobs.ashbyhq.com',
  'lever.co', 'jobs.lever.co'
]);
const blockedDomains = new Set(['linkedin.com', 'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'youtube.com', 'github.com']);
const genericNames = /^(?:careers?|jobs?|job board|job openings?|greenhouse|ashby|lever|apply|home|homepage|company|our company)$/i;

function isAtsHost(host: string): boolean {
  return [...atsDomains].some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function decodeHtml(value: string): string {
  return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#x2F;|&#47;/gi, '/');
}

export function normalizeCompanyName(value: string): string {
  return text(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(incorporated|inc|corp|corporation|company|co|limited|ltd|llc|plc|gmbh|ag|s\.a\.?|p\.c\.?)\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

export function normalizeCompanyDomain(value: string): string {
  const raw = text(value);
  if (!raw) return '';
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); }
  catch { return ''; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  // A relative link such as `about-us` must not become a company domain.
  // Requiring a dotted hostname also filters localhost-like values and other
  // path fragments that URL() accepts as hosts when given a synthetic scheme.
  if (!host || !host.includes('.') || host.includes('..') || isAtsHost(host) || blockedDomains.has(host) || [...blockedDomains].some((domain) => host.endsWith(`.${domain}`))) return '';
  return host;
}

export function isAtsDomain(value: string): boolean {
  const raw = text(value);
  try {
    const host = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '');
    return isAtsHost(host);
  } catch { return false; }
}

function websiteForDomain(domain: string): string {
  return domain ? `https://${domain}` : '';
}

function valueAt(source: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = source;
  for (const key of path) {
    const object = record(current);
    if (!object) return undefined;
    current = object[key];
  }
  return current;
}

function firstText(source: Record<string, unknown>, paths: string[][]): string {
  for (const path of paths) {
    const value = text(valueAt(source, path));
    if (value && !genericNames.test(value)) return value;
  }
  return '';
}

function firstDomain(source: Record<string, unknown>, paths: string[][]): string {
  for (const path of paths) {
    const value = normalizeCompanyDomain(text(valueAt(source, path)));
    if (value) return value;
  }
  return '';
}

const namePaths = [
  ['company_name'], ['companyName'], ['employer_name'], ['employerName'],
  ['company', 'display_name'], ['company', 'name'], ['employer', 'name'],
  ['organization', 'name'], ['hiringOrganization', 'name'], ['hiring_organization', 'name']
];
const domainPaths = [
  ['company_website'], ['companyWebsite'], ['company_url'], ['companyUrl'], ['employer_website'], ['employerWebsite'],
  ['company', 'website'], ['company', 'url'], ['company', 'domain'], ['employer', 'website'], ['employer', 'url'],
  ['organization', 'url'], ['organization', 'website'], ['organization', 'publicWebsite'], ['organization', 'customJobsPageUrl'],
  ['hiringOrganization', 'url'], ['hiringOrganization', 'website'], ['hiringOrganization', 'publicWebsite'], ['hiring_organization', 'url'],
  ['website'], ['domain']
];

export function identityFromPayload(value: unknown, source = 'ats_payload'): CompanyIdentity {
  const sourceRecord = record(value);
  if (!sourceRecord) return { confidence: 'unknown', sources: [], evidence: {} };
  const name = firstText(sourceRecord, namePaths);
  const domain = firstDomain(sourceRecord, domainPaths);
  return {
    ...(name ? { name } : {}),
    ...(domain ? { domain, website: websiteForDomain(domain) } : {}),
    confidence: name && domain ? 'high' : name || domain ? 'medium' : 'unknown',
    sources: name || domain ? [source] : [],
    evidence: name || domain ? { source, name, domain } : {}
  };
}

function mergeIdentities(values: CompanyIdentity[]): CompanyIdentity {
  const usable = values.filter((value) => value.name || value.domain);
  const names = new Map<string, { value: string; count: number; sources: Set<string> }>();
  const domains = new Map<string, { value: string; count: number; sources: Set<string> }>();
  for (const value of usable) {
    if (value.name) {
      const key = normalizeCompanyName(value.name);
      if (key) {
        const current = names.get(key) ?? { value: value.name, count: 0, sources: new Set<string>() };
        current.count += 1; value.sources.forEach((source) => current.sources.add(source)); names.set(key, current);
      }
    }
    if (value.domain) {
      const current = domains.get(value.domain) ?? { value: value.domain, count: 0, sources: new Set<string>() };
      current.count += 1; value.sources.forEach((source) => current.sources.add(source)); domains.set(value.domain, current);
    }
  }
  const name = [...names.values()].sort((a, b) => b.count - a.count || a.value.length - b.value.length)[0];
  const domain = [...domains.values()].sort((a, b) => b.count - a.count || a.value.length - b.value.length)[0];
  const sources = [...new Set([...usable.flatMap((value) => value.sources)])];
  const evidence = { observations: usable.map((value) => value.evidence).filter((value) => Object.keys(value).length) };
  return {
    ...(name ? { name: name.value } : {}),
    ...(domain ? { domain: domain.value, website: websiteForDomain(domain.value) } : {}),
    confidence: name && domain ? (sources.includes('ats_board_page') || sources.includes('ats_payload') ? 'high' : 'medium') : name || domain ? 'medium' : 'unknown',
    sources,
    evidence
  };
}

export function identityFromListings(listings: NormalizedJobListing[]): CompanyIdentity {
  const identities: CompanyIdentity[] = listings.map((listing) => {
    const fromPayload = identityFromPayload(listing.raw);
    const rawContent = record(listing.raw)?.content;
    const content = [typeof rawContent === 'string' ? rawContent : '', listing.descriptionHtml ?? ''].filter(Boolean).join('\n');
    const decodedContent = decodeHtml(content);
    const contentDomain = listingContentWebsite(decodedContent, listing.companyName || fromPayload.name || '');
    const contentIdentity: CompanyIdentity = contentDomain
      ? { domain: contentDomain, website: websiteForDomain(contentDomain), confidence: 'medium', sources: ['ats_payload'], evidence: { listingContentDomain: contentDomain } }
      : { confidence: 'unknown', sources: [], evidence: {} };
    const merged = mergeCompanyIdentities(fromPayload, contentIdentity);
    if (listing.companyName && !merged.name) return { ...merged, name: listing.companyName, confidence: merged.domain ? 'high' : 'medium', sources: [...merged.sources, 'ats_payload'], evidence: { ...merged.evidence, listingCompanyName: listing.companyName } };
    return merged;
  });
  return mergeIdentities(identities);
}

function jsonLdValues(html: string): Record<string, unknown>[] {
  const values: Record<string, unknown>[] = [];
  const scripts = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scripts)) {
    try {
      const parsed: unknown = JSON.parse(decodeHtml(match[1]));
      const visit = (value: unknown) => {
        if (Array.isArray(value)) return value.forEach(visit);
        const object = record(value); if (!object) return;
        values.push(object);
        if (object['@graph']) visit(object['@graph']);
      };
      visit(parsed);
    } catch { /* A page may contain invalid or templated JSON-LD. */ }
  }
  return values;
}

function metaValue(html: string, key: string): string {
  const pattern = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["'][^>]*>`, 'i');
  return decodeHtml(html.match(pattern)?.[1] ?? '');
}

function titleValue(html: string): string {
  return decodeHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
}

function assignedJsonObject(html: string, assignment: string): Record<string, unknown> | undefined {
  const assignmentIndex = html.indexOf(assignment);
  if (assignmentIndex < 0) return undefined;
  const start = html.indexOf('{', assignmentIndex + assignment.length);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const character = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) {
      try {
        const parsed: unknown = JSON.parse(html.slice(start, index + 1));
        return record(parsed);
      } catch { return undefined; }
    }
  }
  return undefined;
}

function nameFromTitle(title: string, provider: AtsProvider): string {
  const cleaned = text(title).replace(/\s+/g, ' ');
  const explicit = cleaned.match(/^(?:careers?|jobs?|job openings?)\s+(?:at|with|for)\s+([^|–—-]+)/i)?.[1]
    ?? cleaned.match(/^(.+?)\s+(?:careers?|jobs?|job openings?)$/i)?.[1];
  const candidates = [explicit ?? '', ...cleaned.split(/\s*[|–—-]\s*/g)];
  const providerName = provider === 'greenhouse' ? 'greenhouse' : provider;
  return candidates.map((candidate) => candidate.replace(new RegExp(`\\b${providerName}\\b`, 'ig'), '').replace(/[|]+$/, '').trim()).find((candidate) => candidate && !genericNames.test(candidate) && !genericPageName(candidate) && candidate.length > 2) ?? '';
}

function anchorWebsite(html: string): string {
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let best: { domain: string; score: number } | undefined;
  for (const match of html.matchAll(anchors)) {
    const attributes = match[1];
    const href = decodeHtml(attributes.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1] ?? '').trim();
    // Only absolute links are evidence of a public company website. Relative
    // paths are common in career sites and are not domains.
    if (!/^https?:\/\//i.test(href)) continue;
    const domain = normalizeCompanyDomain(href);
    if (!domain) continue;
    const label = text(match[2].replace(/<[^>]+>/g, ''));
    const context = `${label} ${attributes}`;
    let score = 0;
    if (/company|website|homepage|visit|about|learn more|logo|home/i.test(context)) score += 10;
    try {
      if (/\b(?:careers?|jobs?|openings?|opportunities|join|work-with-us)\b/i.test(new URL(href).pathname)) score += 8;
    } catch { /* the absolute URL was already normalized above */ }
    if (!score) continue;
    if (!best || score > best.score) best = { domain, score };
  }
  return best?.domain ?? '';
}

function listingContentWebsite(value: string, companyName: string): string {
  const companyKey = normalizeCompanyName(companyName);
  const domainMatchesCompany = (domain: string) => {
    if (!companyKey) return false;
    return domain.split('.').some((part) => normalizeCompanyName(part) === companyKey || (companyKey.length >= 5 && normalizeCompanyName(part).includes(companyKey)));
  };
  const trustedPath = (href: string) => {
    try { return /\b(?:careers?|jobs?|openings?|opportunities|join|work-with-us)\b/i.test(new URL(href).pathname); }
    catch { return false; }
  };
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let best: { domain: string; score: number } | undefined;
  for (const match of value.matchAll(anchors)) {
    const attributes = match[1];
    const href = decodeHtml(attributes.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1] ?? '').trim();
    const domain = normalizeCompanyDomain(href);
    if (!domain) continue;
    let score = trustedPath(href) ? 12 : 0;
    if (domainMatchesCompany(domain)) score += 8;
    const label = text(match[2].replace(/<[^>]+>/g, ''));
    if (/\b(?:company|corporate|website|homepage|visit us|our site)\b/i.test(`${label} ${attributes}`)) score += 6;
    if (score >= 8 && (!best || score > best.score)) best = { domain, score };
  }
  if (best) return best.domain;
  for (const match of value.matchAll(/https?:\/\/[^\s<>'"]+/gi)) {
    const href = match[0].replace(/[),.;!?]+$/, '');
    const domain = normalizeCompanyDomain(href);
    if (!domain || (!trustedPath(href) && !domainMatchesCompany(domain))) continue;
    return domain;
  }
  return '';
}

function companyNameFromDomain(domain: string): string {
  const label = domain.split('.')[0] ?? '';
  return label.replace(/[-_]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase()).trim();
}

function isWorkdayIdentifierName(value: string): boolean {
  const name = text(value);
  return !name || name.includes('|') || /(?:\.wd\d+\.)|(?:\.myworkdayjobs\.com)|^https?:\/\//i.test(name);
}

export function workdayEmployerFallbackName(identifier: string, fallbackName = ''): string {
  if (!isWorkdayIdentifierName(fallbackName)) return fallbackName.trim();
  const tenant = identifier.split('|')[1] || '';
  return tenant.replace(/[._-]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase()).trim();
}

function genericPageName(value: string): boolean {
  const normalized = normalizeCompanyName(value);
  return !normalized || /^(explore|open|join|careers|jobs|jobopenings|careersat|joinourteam|workwithus|pagenotfound|pagetitle|justamoment)/.test(normalized);
}

export function identityFromAtsHtml(html: string, provider: AtsProvider): CompanyIdentity {
  const observations: CompanyIdentity[] = [];
  if (provider === 'ashby') {
    const appData = assignedJsonObject(html, 'window.__appData');
    if (appData?.organization) observations.push(identityFromPayload({ organization: appData.organization }, 'ats_board_page'));
  }
  for (const value of jsonLdValues(html)) {
    const type = text(value['@type']).toLowerCase();
    const nested = record(value.hiringOrganization) ?? record(value.organization);
    const source = nested ? { organization: nested, hiringOrganization: nested } : { organization: value };
    if (type.includes('organization') || type.includes('jobposting') || nested) observations.push(identityFromPayload(source, 'ats_board_page'));
  }
  const siteName = metaValue(html, 'og:site_name') || metaValue(html, 'application-name');
  const titleName = nameFromTitle(titleValue(html), provider);
  const domain = anchorWebsite(html);
  if (siteName && !genericNames.test(siteName)) observations.push({ name: siteName, confidence: domain ? 'high' : 'medium', sources: ['ats_board_page'], evidence: { meta: 'site_name', name: siteName } });
  if (titleName) observations.push({ name: titleName, confidence: domain ? 'high' : 'medium', sources: ['ats_board_title'], evidence: { title: titleValue(html), name: titleName } });
  if (domain) observations.push({ domain, website: websiteForDomain(domain), confidence: titleName || siteName ? 'high' : 'medium', sources: ['ats_board_page'], evidence: { anchorDomain: domain } });
  return mergeIdentities(observations);
}

export function mergeCompanyIdentities(...values: CompanyIdentity[]): CompanyIdentity {
  return mergeIdentities(values);
}

function websiteSearchResultMatches(title: string, companyName: string, domain: string): boolean {
  const company = normalizeCompanyName(companyName);
  const titleName = normalizeCompanyName(title.replace(/\b(?:official\s+)?(?:company\s+)?website\b/ig, ' '));
  const brand = normalizeCompanyName(domain.split('.')[0] ?? '');
  if (!company || company.length < 3) return false;
  if (titleName && (titleName === company || titleName.includes(company) || company.includes(titleName))) return true;
  if (brand && (brand === company || brand.includes(company) || company.includes(brand))) return true;
  const ignored = new Set(['company', 'limited', 'incorporated', 'inc', 'llc', 'ltd', 'corp', 'corporation', 'group', 'the', 'and', 'official', 'website']);
  const tokens = companyName.toLowerCase().match(/[a-z0-9]+/g)?.filter((token) => token.length >= 3 && !ignored.has(token)) ?? [];
  const titleTokens = new Set(title.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  return tokens.length > 1 && tokens.filter((token) => titleTokens.has(token)).length >= Math.min(2, tokens.length);
}

export async function discoverCompanyWebsiteWithTinyfish(identity: CompanyIdentity, fallbackName: string, boardIdentifier: string): Promise<CompanyIdentity> {
  if (identity.domain && normalizeCompanyDomain(identity.domain)) return identity;
  const companyName = identity.name?.trim() || fallbackName.trim();
  if (companyName.length < 3) return identity;
  const query = `"${companyName.replace(/["\\]/g, '')}" official company website`;
  try {
    const search = await tinyfishSearch(query);
    for (const result of search.results) {
      const url = typeof result.url === 'string' ? result.url : '';
      const title = typeof result.title === 'string' ? result.title : '';
      const domain = normalizeCompanyDomain(url);
      if (!domain || !websiteSearchResultMatches(title, companyName, domain)) continue;
      return {
        ...identity,
        name: identity.name || companyName,
        domain,
        website: websiteForDomain(domain),
        confidence: identity.name ? 'high' : 'medium',
        sources: [...new Set([...identity.sources, 'tinyfish_website'])],
        evidence: { ...identity.evidence, tinyfishWebsite: { query, resultUrl: url, resultTitle: title, boardIdentifier } }
      };
    }
  } catch {
    // TinyFish is a fallback only; failed search must preserve existing identity data.
  }
  return identity;
}

const candidateDomainSuffixes = ['com', 'ai', 'co', 'io', 'org'];
const genericCandidateTokens = new Set(['apply', 'board', 'boards', 'careers', 'company', 'engineering', 'job', 'jobs', 'jobboard', 'jobboards', 'team']);
const candidateDiscoveryCache = new Map<string, { expiresAt: number; identity?: CompanyIdentity }>();
const candidateDiscoveryTtlMs = 24 * 60 * 60 * 1_000;

function candidateToken(value: string): string {
  const token = normalizeCompanyName(value);
  return token.length >= 3 && token.length <= 40 && !genericCandidateTokens.has(token) && !genericPageName(value) ? token : '';
}

export function candidateCompanyDomains(companyName: string, boardIdentifier: string, fallbackName = ''): string[] {
  const tokens = [...new Set([candidateToken(boardIdentifier), candidateToken(companyName), candidateToken(fallbackName)].filter(Boolean))];
  return candidateDomainSuffixes.flatMap((suffix) => tokens.map((token) => `${token}.${suffix}`));
}

function companyNameFromBoardIdentifier(identifier: string): string {
  const token = candidateToken(identifier);
  return token ? identifier.replace(/[._-]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase()).trim() : '';
}

function pageNames(html: string): string[] {
  const names = [metaValue(html, 'og:site_name'), metaValue(html, 'og:title'), metaValue(html, 'application-name'), titleValue(html)];
  for (const value of jsonLdValues(html)) {
    if (typeof value.name === 'string') names.push(value.name);
    for (const key of ['organization', 'hiringOrganization', 'publisher']) {
      const nested = record(value[key]);
      if (nested && typeof nested.name === 'string') names.push(nested.name);
    }
  }
  return names.filter(Boolean);
}

function pageMatchesCompany(html: string, companyName: string): boolean {
  const target = normalizeCompanyName(companyName);
  if (target.length < 3 || !candidateToken(companyName)) return false;
  return pageNames(html).some((value) => {
    const observed = normalizeCompanyName(value);
    return observed === target || (target.length >= 5 && (observed.includes(target) || target.includes(observed)));
  });
}

async function discoverCandidateDomain(provider: string, identifier: string, companyNames: string[]): Promise<CompanyIdentity | undefined> {
  const names = [...new Set(companyNames.map((name) => name.trim()).filter(Boolean))];
  const candidates = candidateCompanyDomains(names[0] ?? '', identifier, names[1] ?? '').slice(0, 6);
  if (!candidates.length) return undefined;
  const cacheKey = `${provider}:${identifier.toLowerCase()}:${names.map(normalizeCompanyName).join('|')}`;
  const cached = candidateDiscoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.identity;
  for (const candidate of candidates) {
    try {
      const response = await fetch(`https://${candidate}`, {
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
        signal: AbortSignal.timeout(8_000)
      });
      if (!response.ok || !response.url) continue;
      const domain = normalizeCompanyDomain(response.url);
      if (!domain || isAtsDomain(response.url)) continue;
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !/html|xhtml/i.test(contentType)) continue;
      const html = await response.text();
      const matchedName = names.find((name) => pageMatchesCompany(html, name));
      if (!matchedName) continue;
      const identity: CompanyIdentity = {
        name: matchedName,
        domain,
        website: websiteForDomain(domain),
        confidence: 'medium',
        sources: ['domain_candidate'],
        evidence: { candidateUrl: `https://${candidate}`, finalUrl: response.url, companyName: matchedName, boardIdentifier: identifier }
      };
      candidateDiscoveryCache.set(cacheKey, { expiresAt: Date.now() + candidateDiscoveryTtlMs, identity });
      return identity;
    } catch { /* Candidate discovery is best effort and must not fail polling. */ }
  }
  candidateDiscoveryCache.set(cacheKey, { expiresAt: Date.now() + candidateDiscoveryTtlMs });
  return undefined;
}

function publicBoardUrl(provider: Extract<AtsProvider, 'greenhouse' | 'ashby' | 'lever'>, identifier: string): string {
  if (provider === 'greenhouse') return `https://boards.greenhouse.io/${encodeURIComponent(identifier)}`;
  if (provider === 'ashby') return `https://jobs.ashbyhq.com/${encodeURIComponent(identifier)}`;
  return `https://jobs.lever.co/${encodeURIComponent(identifier)}`;
}

export async function resolveAtsBoardIdentity(provider: Extract<AtsProvider, 'greenhouse' | 'ashby' | 'lever'>, identifier: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const fromListings = identityFromListings(listings);
  if (fromListings.name && fromListings.domain) return fromListings;
  let merged = fromListings;
  try {
    const response = await fetch(publicBoardUrl(provider, identifier), { headers: { Accept: 'text/html', 'User-Agent': 'hiring-signal-discovery-identity/0.1' }, signal: AbortSignal.timeout(15_000) });
    const finalDomain = normalizeCompanyDomain(response.url);
    const pageIdentity = response.ok ? identityFromAtsHtml(await response.text(), provider) : { confidence: 'unknown' as const, sources: [], evidence: {} };
    merged = mergeCompanyIdentities(fromListings, pageIdentity);
    if (finalDomain) {
      const redirectName = companyNameFromDomain(finalDomain);
      const name = merged.name && !genericPageName(merged.name) ? merged.name : redirectName;
      return {
        ...(name ? { name } : {}),
        domain: finalDomain,
        website: websiteForDomain(finalDomain),
        confidence: name ? 'high' : 'medium',
        sources: [...new Set([...merged.sources, 'ats_redirect'])],
        evidence: { ...merged.evidence, redirect: { url: response.url, domain: finalDomain, name: redirectName } }
      };
    }
  } catch { /* Identity discovery should never make a listing poll fail. */ }
  if (!merged.domain) {
    const candidateNames = [merged.name, companyNameFromBoardIdentifier(identifier), fallbackName].filter((name): name is string => Boolean(name));
    const candidate = candidateNames.length ? await discoverCandidateDomain(provider, identifier, candidateNames) : undefined;
    if (candidate) return mergeCompanyIdentities(merged, candidate);
  }
  return merged;
}

export async function resolveWorkdayBoardIdentity(identifier: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const [host, , site] = identifier.split('|');
  const fromListings = identityFromListings(listings);
  const safeFallback = workdayEmployerFallbackName(identifier, fallbackName);
  if (!host || !site) return { ...fromListings, name: fromListings.name || safeFallback, confidence: fromListings.confidence === 'unknown' && safeFallback ? 'low' : fromListings.confidence };
  try {
    const response = await fetch(`https://${host}/en-US/${encodeURIComponent(site)}`, {
      headers: { Accept: 'text/html', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return { ...fromListings, name: fromListings.name || safeFallback, confidence: fromListings.confidence === 'unknown' && safeFallback ? 'low' : fromListings.confidence };
    const html = await response.text();
    const description = metaValue(html, 'og:description');
    const pageIdentity = identityFromAtsHtml(html, 'workday');
    const pageName = description.match(/^([^.!?]{1,80}?)\s+is\s+(?:the|a|an)\b/i)?.[1]?.trim() || '';
    const rawName = pageName || pageIdentity.name || fromListings.name || safeFallback;
    const name = isWorkdayIdentifierName(rawName) ? safeFallback : rawName;
    const normalizedName = normalizeCompanyName(name);
    const domains = [...description.matchAll(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi)].map((match) => normalizeCompanyDomain(match[0]));
    const domain = domains.find((candidate) => candidate && normalizeCompanyName(candidate.split('.')[0]) === normalizeCompanyName(pageName || name)) || pageIdentity.domain || fromListings.domain || '';
    return {
      ...(name ? { name } : {}),
      ...(domain ? { domain, website: websiteForDomain(domain) } : pageIdentity.website ? { domain: pageIdentity.domain, website: pageIdentity.website } : fromListings.website ? { domain: fromListings.domain, website: fromListings.website } : {}),
      confidence: domain && name ? 'high' : name ? 'medium' : fromListings.confidence,
      sources: [...new Set([...fromListings.sources, ...pageIdentity.sources, ...(pageName || domain ? ['ats_board_page'] : [])])],
      evidence: { ...pageIdentity.evidence, workdayTenant: identifier.split('|')[1] || '', workdaySite: site, ...(domain ? { descriptionDomain: domain } : {}) }
    };
  } catch {
    return { ...fromListings, name: fromListings.name || safeFallback, confidence: fromListings.confidence === 'unknown' && safeFallback ? 'low' : fromListings.confidence };
  }
}

export async function resolveBambooHrBoardIdentity(identifier: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const fromListings = identityFromListings(listings);
  try {
    const response = await fetch(`https://${encodeURIComponent(identifier)}.bamboohr.com/careers`, {
      headers: { Accept: 'text/html', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
    const html = await response.text();
    const pageIdentity = identityFromAtsHtml(html, 'bamboohr');
    const merged = mergeCompanyIdentities(fromListings, pageIdentity);
    const name = merged.name || fallbackName;
    return { ...merged, ...(name ? { name } : {}), confidence: merged.confidence === 'unknown' && name ? 'low' : merged.confidence };
  } catch {
    return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
  }
}

export async function resolveManatalBoardIdentity(identifier: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const fromListings = identityFromListings(listings);
  try {
    const response = await fetch(`https://api.manatal.com/open/v3/career-page/${encodeURIComponent(identifier)}/`, {
      headers: { Accept: 'application/json', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
    const payload = record(await response.json());
    const name = text(payload?.name) || fromListings.name || fallbackName;
    const domain = normalizeCompanyDomain(text(payload?.website)) || fromListings.domain || '';
    return {
      ...(name ? { name } : {}),
      ...(domain ? { domain, website: websiteForDomain(domain) } : {}),
      confidence: domain && name ? 'high' : name ? 'medium' : 'unknown',
      sources: [...new Set([...fromListings.sources, ...(name || domain ? ['ats_board_page'] : [])])],
      evidence: { manatalCareerPage: identifier, ...(domain ? { profileWebsite: domain } : {}) }
    };
  } catch {
    return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
  }
}

export async function resolveHtmlBoardIdentity(provider: AtsProvider, boardUrl: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const fromListings = identityFromListings(listings);
  try {
    const response = await fetch(boardUrl, {
      headers: { Accept: 'text/html', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    const page = response.ok ? identityFromAtsHtml(await response.text(), provider) : { confidence: 'unknown' as const, sources: [], evidence: {} };
    const merged = mergeCompanyIdentities(fromListings, page);
    const name = merged.name || fallbackName;
    return { ...merged, ...(name ? { name } : {}), confidence: merged.confidence === 'unknown' && name ? 'low' : merged.confidence };
  } catch {
    return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
  }
}

export async function resolveWorkableBoardIdentity(identifier: string, listings: NormalizedJobListing[] = [], fallbackName = ''): Promise<CompanyIdentity> {
  const fromListings = identityFromListings(listings);
  try {
    const response = await fetch(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(identifier)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'hiring-signal-discovery-identity/0.1' },
      signal: AbortSignal.timeout(15_000)
    });
    const payload = response.ok ? record(await response.json()) : undefined;
    const name = text(payload?.name) || fromListings.name || fallbackName;
    return { ...fromListings, ...(name ? { name } : {}), confidence: fromListings.domain ? fromListings.confidence : name ? 'medium' : 'unknown', sources: [...new Set([...fromListings.sources, ...(payload?.name ? ['ats_board_page'] : [])])], evidence: { ...fromListings.evidence, ...(payload?.name ? { workableAccount: identifier } : {}) } };
  } catch {
    return { ...fromListings, name: fromListings.name || fallbackName, confidence: fromListings.confidence === 'unknown' && fallbackName ? 'low' : fromListings.confidence };
  }
}
