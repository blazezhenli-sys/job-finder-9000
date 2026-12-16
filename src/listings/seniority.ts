/** Infer a conservative, filter-friendly seniority label from a job title. */
export function inferSeniority(title: string): string {
  const normalized = title.toLowerCase().replace(/[()[\],]/g, ' ').replace(/\s+/g, ' ').trim();
  // Match standalone level terms, including common staff/principal variants.
  if (/\b(intern|internship)\b/.test(normalized)) return 'intern';
  if (/\b(junior|jr\.?|entry[- ]level|early career|graduate)\b/.test(normalized)) return 'junior';
  if (/\b(principal|distinguished|fellow)\b/.test(normalized)) return 'principal';
  if (/\b(lead|tech lead|team lead)\b/.test(normalized)) return 'lead';
  if (/\b(staff|senior|sr\.?)\b/.test(normalized)) return 'senior';
  if (/\b(mid[- ]level|intermediate)\b/.test(normalized)) return 'mid';
  return '';
}

export function withInferredSeniority<T extends { title: string; seniority?: string }>(listing: T): T {
  return listing.seniority?.trim() ? listing : { ...listing, seniority: inferSeniority(listing.title) };
}
