CREATE TABLE "concurrency_slots" (
	"key" text PRIMARY KEY NOT NULL,
	"max_running" integer NOT NULL,
	CONSTRAINT "concurrency_slots_max_running_check" CHECK ("concurrency_slots"."max_running" >= 1)
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "concurrency_key" text;--> statement-breakpoint
CREATE INDEX "tasks_running_keys" ON "tasks" USING btree ("concurrency_key") WHERE "tasks"."lease_owner" IS NOT NULL AND "tasks"."concurrency_key" IS NOT NULL;