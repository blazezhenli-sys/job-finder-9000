-- Earlier size-enrichment builds could schedule a future check without having
-- a LinkedIn URL. Those timestamps do not represent an actual LinkedIn attempt.
UPDATE employers e
SET company_size_next_attempt_at = NULL
WHERE e.company_size IN ('', 'unknown')
  AND e.employee_count IS NULL
  AND EXISTS (
    SELECT 1 FROM company_social_links sl
    WHERE sl.employer_id = e.id AND sl.platform = 'linkedin' AND sl.is_active
  );
