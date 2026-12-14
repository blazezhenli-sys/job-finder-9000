CREATE INDEX IF NOT EXISTS job_boards_employer_id_idx ON job_boards (employer_id) WHERE employer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS job_listings_active_employer_id_idx ON job_listings (employer_id) WHERE is_active AND employer_id IS NOT NULL;
