CREATE INDEX IF NOT EXISTS job_listings_active_source_updated_idx
  ON job_listings (source_updated_at DESC NULLS LAST)
  WHERE is_active;
