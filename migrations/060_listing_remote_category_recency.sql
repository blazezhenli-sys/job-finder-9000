CREATE INDEX CONCURRENTLY IF NOT EXISTS job_listings_active_remote_category_recency_idx
  ON job_listings (
    remote_mode,
    (COALESCE(NULLIF(job_category, ''), 'unknown')),
    first_observed_at DESC
  ) INCLUDE (employer_id)
  WHERE is_active;
