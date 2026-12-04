CREATE TABLE "run_watches" (
	"run_id" uuid NOT NULL,
	"engine_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_watches_run_id_engine_id_pk" PRIMARY KEY("run_id","engine_id")
);
--> statement-breakpoint
CREATE INDEX "run_watches_expiry" ON "run_watches" USING btree ("expires_at");