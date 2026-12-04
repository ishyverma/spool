ALTER TABLE "runs" ADD COLUMN "queue" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "replay_of" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "replay_from" integer;--> statement-breakpoint
-- NOT VALID: existing rows have both columns null and pass, so the table is not scanned
-- under the lock; every row written from now on is checked. (Edited by hand from the
-- generated migration.)
ALTER TABLE "runs" ADD CONSTRAINT "runs_replay_check" CHECK (("runs"."replay_of" IS NULL) = ("runs"."replay_from" IS NULL)) NOT VALID;