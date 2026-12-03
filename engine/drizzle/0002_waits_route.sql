-- Nothing wrote to waits before ctx.sleep, so the table is empty and NOT NULL needs no default.
ALTER TABLE "waits" ADD COLUMN "queue" text NOT NULL;--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "workflow" text NOT NULL;