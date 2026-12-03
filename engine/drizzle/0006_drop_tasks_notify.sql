-- The tasks triggers notified inside the transaction that made tasks claimable (0005). A
-- notifying commit takes one database-wide lock and holds it until the commit is flushed,
-- so under load every trigger's commit queued behind the disk; the soak measured
-- multi-second stalls. The engine now notifies after the commit, in a statement of its own
-- (D98).
DROP TRIGGER tasks_notify_insert ON tasks;--> statement-breakpoint
DROP TRIGGER tasks_notify_update ON tasks;--> statement-breakpoint
DROP FUNCTION spool_notify_claimable();
