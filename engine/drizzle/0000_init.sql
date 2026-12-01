CREATE TABLE "events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"tenant_id" text NOT NULL,
	"workflow" text NOT NULL,
	"key" text NOT NULL,
	"run_id" uuid NOT NULL,
	"input_hash" "bytea" NOT NULL,
	CONSTRAINT "idempotency_keys_tenant_id_workflow_key_pk" PRIMARY KEY("tenant_id","workflow","key")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"workflow" text NOT NULL,
	"status" text NOT NULL,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"error" jsonb,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runs_status_check" CHECK ("runs"."status" IN ('queued','running','sleeping','waiting','succeeded','failed','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "step_attempts" (
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"failure" integer NOT NULL,
	"error" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	CONSTRAINT "step_attempts_run_id_seq_failure_pk" PRIMARY KEY("run_id","seq","failure")
);
--> statement-breakpoint
CREATE TABLE "steps" (
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"output" jsonb,
	"error" jsonb,
	"attempts" integer DEFAULT 1 NOT NULL,
	"tokens_in" integer,
	"tokens_out" integer,
	"cost_usd" numeric(12, 6),
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "steps_run_id_seq_pk" PRIMARY KEY("run_id","seq"),
	CONSTRAINT "steps_kind_check" CHECK ("steps"."kind" IN ('run','sleep','wait_event','llm')),
	CONSTRAINT "steps_status_check" CHECK ("steps"."status" IN ('succeeded','failed'))
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tasks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"queue" text NOT NULL,
	"tenant_id" text NOT NULL,
	"workflow" text NOT NULL,
	"concurrency_key" text,
	"priority" smallint DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"step_failures" integer DEFAULT 0 NOT NULL,
	"lease_expiries" integer DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	CONSTRAINT "tasks_run_id_unique" UNIQUE("run_id"),
	CONSTRAINT "tasks_lease_check" CHECK (("tasks"."lease_owner" IS NULL) = ("tasks"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "waits" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"seq" integer NOT NULL,
	"tenant_id" text NOT NULL,
	"kind" text NOT NULL,
	"wake_at" timestamp with time zone NOT NULL,
	"event_name" text,
	"match" jsonb,
	CONSTRAINT "waits_kind_check" CHECK ("waits"."kind" IN ('sleep','event')),
	CONSTRAINT "waits_event_check" CHECK (("waits"."kind" = 'event') = ("waits"."event_name" IS NOT NULL) AND ("waits"."event_name" IS NULL) = ("waits"."match" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "events_lookup" ON "events" USING btree ("tenant_id","name","created_at");--> statement-breakpoint
CREATE INDEX "tasks_ready" ON "tasks" USING btree ("queue","priority" DESC NULLS FIRST,"run_after") WHERE "tasks"."lease_owner" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_leases" ON "tasks" USING btree ("lease_expires_at") WHERE "tasks"."lease_owner" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "waits_wake" ON "waits" USING btree ("wake_at");--> statement-breakpoint
CREATE INDEX "waits_event" ON "waits" USING btree ("tenant_id","event_name") WHERE "waits"."kind" = 'event';