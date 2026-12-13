UPDATE job_boards
SET board_url = 'https://' || split_part(board_identifier, '|', 1) || '/en-US/' || split_part(board_identifier, '|', 3),
    updated_at = now()
WHERE provider = 'workday'
  AND length(board_identifier) - length(replace(board_identifier, '|', '')) = 2
  AND position('|' IN board_url) > 0;

WITH workday_names AS (
  SELECT DISTINCT ON (b.employer_id)
    b.employer_id,
    CASE
      WHEN lower(split_part(b.board_identifier, '|', 3)) = 'external' THEN split_part(b.board_identifier, '|', 2)
      ELSE regexp_replace(split_part(b.board_identifier, '|', 3), '[_-]?(careers?)$', '', 'i')
    END AS source_name,
    b.board_identifier
  FROM job_boards b
  WHERE b.provider = 'workday'
    AND length(b.board_identifier) - length(replace(b.board_identifier, '|', '')) = 2
  ORDER BY b.employer_id, b.created_at
), normalized_names AS (
  SELECT employer_id, board_identifier,
    regexp_replace(initcap(regexp_replace(replace(replace(source_name, '.', ' '), '_', ' '), '[-]+', ' ', 'g')), '\mCc\M$', 'CC') AS display_name
  FROM workday_names
)
UPDATE employers e
SET name = w.display_name,
    identity_name_source = 'ats_slug',
    updated_at = now()
FROM normalized_names w
WHERE e.id = w.employer_id
  AND e.name = w.board_identifier
  AND e.identity_name_source IN ('legacy', 'ats_slug')
  AND NOT EXISTS (
    SELECT 1 FROM employers existing
    WHERE existing.id <> e.id
      AND existing.name = w.display_name
      AND existing.website = e.website
  );
