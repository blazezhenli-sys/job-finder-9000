CREATE OR REPLACE FUNCTION notify_task_queue_change() RETURNS trigger AS $$
DECLARE
  task_kind text;
BEGIN
  task_kind := CASE TG_TABLE_NAME
    WHEN 'listing_poll_tasks' THEN 'listing'
    WHEN 'company_enrichment_tasks' THEN 'enrichment'
    WHEN 'company_social_poll_tasks' THEN 'social'
  END;
  IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_notify('task_queue_changes', json_build_object('kind', task_kind, 'id', NEW.id)::text);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS listing_poll_tasks_realtime ON listing_poll_tasks;
CREATE TRIGGER listing_poll_tasks_realtime AFTER INSERT OR UPDATE OF status ON listing_poll_tasks
  FOR EACH ROW EXECUTE FUNCTION notify_task_queue_change();

DROP TRIGGER IF EXISTS company_enrichment_tasks_realtime ON company_enrichment_tasks;
CREATE TRIGGER company_enrichment_tasks_realtime AFTER INSERT OR UPDATE OF status ON company_enrichment_tasks
  FOR EACH ROW EXECUTE FUNCTION notify_task_queue_change();

DROP TRIGGER IF EXISTS company_social_poll_tasks_realtime ON company_social_poll_tasks;
CREATE TRIGGER company_social_poll_tasks_realtime AFTER INSERT OR UPDATE OF status ON company_social_poll_tasks
  FOR EACH ROW EXECUTE FUNCTION notify_task_queue_change();
