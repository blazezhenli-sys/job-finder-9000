CREATE TABLE IF NOT EXISTS linkedin_job_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id uuid NOT NULL UNIQUE REFERENCES job_boards(id) ON DELETE CASCADE,
  keywords text NOT NULL,
  job_types text NOT NULL DEFAULT 'all',
  experience_levels text NOT NULL DEFAULT 'all',
  route_params text NOT NULL DEFAULT 'f_TPR=r3600',
  polling_interval_seconds integer NOT NULL DEFAULT 600 CHECK (polling_interval_seconds >= 60),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO linkedin_job_searches (board_id, keywords, job_types, experience_levels, route_params, polling_interval_seconds, status)
SELECT b.id, parsed.q->>'keywords', COALESCE(parsed.q->>'jobTypes', 'all'), COALESCE(parsed.q->>'experienceLevels', 'all'), COALESCE(parsed.q->>'routeParams', ''), GREATEST(60, b.polling_interval_seconds), b.status
FROM job_boards b CROSS JOIN LATERAL (SELECT b.board_identifier::jsonb AS q) parsed
WHERE b.provider='linkedin' AND parsed.q ? 'keywords'
ON CONFLICT (board_id) DO NOTHING;
