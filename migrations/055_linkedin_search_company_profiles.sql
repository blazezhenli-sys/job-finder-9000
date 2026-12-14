WITH candidates AS (
  SELECT DISTINCT ON (l.employer_id, (regexp_match(l.original_url, '-at-([a-z0-9-]+)-[0-9]+/?$'))[1])
    l.employer_id,
    'https://www.linkedin.com/company/' || (regexp_match(l.original_url, '-at-([a-z0-9-]+)-[0-9]+/?$'))[1] || '/' AS profile_url,
    l.original_url AS source_url
  FROM job_listings l
  JOIN job_boards b ON b.id=l.board_id
  WHERE b.provider='linkedin' AND l.employer_id IS NOT NULL AND l.original_url ~* '-at-[a-z0-9-]+-[0-9]+/?$'
  ORDER BY l.employer_id, (regexp_match(l.original_url, '-at-([a-z0-9-]+)-[0-9]+/?$'))[1], l.first_observed_at
), inserted AS (
  INSERT INTO company_social_links (employer_id, platform, profile_url, source_url)
  SELECT employer_id, 'linkedin', profile_url, source_url FROM candidates
  ON CONFLICT (employer_id, platform, profile_url) DO NOTHING
  RETURNING employer_id
)
UPDATE employers e
SET social_enrichment_next_at=now(), company_size_next_attempt_at=now(), updated_at=now()
WHERE e.id IN (SELECT employer_id FROM inserted);
