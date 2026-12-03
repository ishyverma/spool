-- The claim takes turns across tenants (D101): it finds each next tenant with queued work
-- and reads that tenant's tasks in priority and age order, both on this index. No query
-- orders a whole queue any more, so the queue-wide index goes.
DROP INDEX "tasks_ready";--> statement-breakpoint
CREATE INDEX "tasks_fair" ON "tasks" USING btree ("queue","tenant_id","priority" DESC NULLS FIRST,"run_after") WHERE "tasks"."lease_owner" IS NULL;
