CREATE TABLE "event_deliveries" (
	"run_id" uuid NOT NULL,
	"event_id" bigint NOT NULL,
	CONSTRAINT "event_deliveries_run_id_event_id_pk" PRIMARY KEY("run_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "waits" ADD COLUMN "step_name" text;--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_step_name_check" CHECK (("waits"."kind" = 'event') = ("waits"."step_name" IS NOT NULL));