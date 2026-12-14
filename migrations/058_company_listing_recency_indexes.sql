CREATE INDEX IF NOT EXISTS job_listings_active_employer_recency_idx
  ON job_listings (employer_id, (COALESCE(source_updated_at, published_at)) DESC)
  WHERE is_active AND employer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS job_listings_active_board_recency_idx
  ON job_listings (board_id, (COALESCE(source_updated_at, published_at)) DESC)
  WHERE is_active AND employer_id IS NULL;
