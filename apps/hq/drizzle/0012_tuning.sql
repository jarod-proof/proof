CREATE TABLE "hq"."experiment_events" (
	"id" text PRIMARY KEY NOT NULL,
	"experiment_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "hq"."experiments" (
	"id" text PRIMARY KEY NOT NULL,
	"number" integer GENERATED ALWAYS AS IDENTITY (sequence name "hq"."experiments_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"title" text NOT NULL,
	"hypothesis" text NOT NULL,
	"status" text NOT NULL,
	"scope_class" text,
	"changes" jsonb NOT NULL,
	"primary_metric" text NOT NULL,
	"primary_direction" text NOT NULL,
	"guardrails" jsonb NOT NULL,
	"window_kind" text NOT NULL,
	"window_n" integer NOT NULL,
	"auto_keep" boolean NOT NULL,
	"widening" boolean NOT NULL,
	"base_version" integer NOT NULL,
	"applied_version" integer NOT NULL,
	"ended_version" integer,
	"baseline" jsonb NOT NULL,
	"result" jsonb,
	"decision" text,
	"decision_note" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"proposal_id" text,
	"started_by" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "experiments_number_unique" UNIQUE("number"),
	CONSTRAINT "experiments_title_length" CHECK (char_length("hq"."experiments"."title") <= 120),
	CONSTRAINT "experiments_hypothesis_length" CHECK (char_length("hq"."experiments"."hypothesis") <= 500),
	CONSTRAINT "experiments_changes_count" CHECK (jsonb_typeof("hq"."experiments"."changes") = 'array' AND jsonb_array_length("hq"."experiments"."changes") BETWEEN 1 AND 3),
	CONSTRAINT "experiments_guardrails_count" CHECK (jsonb_typeof("hq"."experiments"."guardrails") = 'array' AND jsonb_array_length("hq"."experiments"."guardrails") BETWEEN 1 AND 5),
	CONSTRAINT "experiments_window_n_positive" CHECK ("hq"."experiments"."window_n" >= 1)
);
--> statement-breakpoint
CREATE TABLE "hq"."tuning_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"title" text NOT NULL,
	"evidence" text NOT NULL,
	"risk" text NOT NULL,
	"changes" jsonb NOT NULL,
	"signal_class" text,
	"dedupe_key" text NOT NULL,
	"experiment_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "tuning_proposals_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
ALTER TABLE "hq"."experiment_events" ADD CONSTRAINT "experiment_events_experiment_id_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "hq"."experiments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "experiment_events_experiment_idx" ON "hq"."experiment_events" USING btree ("experiment_id","at");--> statement-breakpoint
CREATE INDEX "experiments_status_idx" ON "hq"."experiments" USING btree ("status");