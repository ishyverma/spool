-- Wake-ups for claimers (D95): every statement that leaves tasks claimable now (a trigger, a
-- wake, an event, a released lease) notifies the channel spool_tasks with each affected
-- queue, once per statement and queue; Postgres also folds identical notifications within a
-- transaction into one. Delivery happens at commit, so a claimer never wakes to a task it
-- cannot see yet. A notification is a hint: engines still poll, in case one is missed.
CREATE FUNCTION spool_notify_claimable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('spool_tasks', claimable.queue)
  FROM (SELECT DISTINCT queue FROM changed
        WHERE lease_owner IS NULL AND run_after <= now()) AS claimable;
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER tasks_notify_insert AFTER INSERT ON tasks
  REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION spool_notify_claimable();--> statement-breakpoint
CREATE TRIGGER tasks_notify_update AFTER UPDATE ON tasks
  REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION spool_notify_claimable();
