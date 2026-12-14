CREATE INDEX CONCURRENTLY IF NOT EXISTS listing_poll_tasks_active_queue_order_idx
  ON listing_poll_tasks (
    (CASE status WHEN 'running' THEN 0 ELSE 1 END),
    queued_at
  )
  WHERE status IN ('queued', 'running');
