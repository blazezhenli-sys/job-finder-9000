ALTER TABLE job_boards ADD COLUMN IF NOT EXISTS resolution_next_attempt_at timestamptz;
