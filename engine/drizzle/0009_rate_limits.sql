CREATE TABLE "rate_buckets" (
	"key" text PRIMARY KEY NOT NULL,
	"capacity" integer NOT NULL,
	"refill_per_sec" numeric NOT NULL,
	"tokens" numeric NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_buckets_capacity_check" CHECK ("rate_buckets"."capacity" >= 1),
	CONSTRAINT "rate_buckets_refill_check" CHECK ("rate_buckets"."refill_per_sec" > 0)
);
--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_kind_check";--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_kind_check" CHECK ("steps"."kind" IN ('run','sleep','wait_event','llm','rate'));