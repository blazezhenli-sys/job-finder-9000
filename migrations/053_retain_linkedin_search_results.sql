UPDATE job_listings l
SET is_active=true, consecutive_missing_checks=0, updated_at=now()
FROM job_boards b
WHERE b.id=l.board_id AND b.provider='linkedin' AND l.is_active=false;
