ALTER TABLE job_listings ADD COLUMN IF NOT EXISTS employer_id uuid REFERENCES employers(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS job_listings_employer_id_idx ON job_listings (employer_id) WHERE employer_id IS NOT NULL;

INSERT INTO employers (name, website, identity_name_source, identity_domain_source, identity_evidence, identity_confidence)
SELECT min(l.company_name), '', 'linkedin_job', 'legacy', '{}'::jsonb, 'low'
FROM job_listings l
JOIN job_boards b ON b.id=l.board_id
WHERE b.provider='linkedin' AND b.provider_job_id IS NOT NULL AND b.provider_job_id <> '' AND b.id IS NOT NULL
  AND l.company_name IS NOT NULL AND btrim(l.company_name) <> ''
GROUP BY lower(regexp_replace(btrim(l.company_name), '\s+', ' ', 'g'))
ON CONFLICT (name, website) DO NOTHING;

UPDATE job_listings l
SET employer_id=(SELECT candidate.id FROM employers candidate
  WHERE lower(regexp_replace(btrim(candidate.name), '\s+', ' ', 'g'))=lower(regexp_replace(btrim(l.company_name), '\s+', ' ', 'g'))
  ORDER BY CASE WHEN candidate.website='' THEN 0 ELSE 1 END, candidate.created_at LIMIT 1)
FROM job_boards b
WHERE b.id=l.board_id AND b.provider='linkedin' AND l.company_name IS NOT NULL AND btrim(l.company_name) <> ''
  AND l.employer_id IS DISTINCT FROM (SELECT candidate.id FROM employers candidate
    WHERE lower(regexp_replace(btrim(candidate.name), '\s+', ' ', 'g'))=lower(regexp_replace(btrim(l.company_name), '\s+', ' ', 'g'))
    ORDER BY CASE WHEN candidate.website='' THEN 0 ELSE 1 END, candidate.created_at LIMIT 1);
