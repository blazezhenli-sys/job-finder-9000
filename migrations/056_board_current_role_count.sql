ALTER TABLE job_boards ADD COLUMN IF NOT EXISTS current_role_count integer NOT NULL DEFAULT 0;

UPDATE job_boards b
SET current_role_count = (
  SELECT count(*)::int
  FROM job_listings l
  WHERE l.board_id = b.id AND l.is_active
);

CREATE INDEX IF NOT EXISTS job_boards_employer_role_count_idx
  ON job_boards (employer_id, current_role_count DESC);
