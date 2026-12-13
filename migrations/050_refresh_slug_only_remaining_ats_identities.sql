UPDATE employers e
SET identity_last_observed_at = NULL,
    updated_at = now()
WHERE e.identity_name_source = 'ats_slug'
  AND e.identity_domain = ''
  AND EXISTS (
    SELECT 1
    FROM job_boards b
    WHERE b.employer_id = e.id
      AND b.provider IN ('greenhouse', 'ashby', 'lever', 'workable', 'jazzhr', 'successfactors', 'zoho_recruit')
  );
