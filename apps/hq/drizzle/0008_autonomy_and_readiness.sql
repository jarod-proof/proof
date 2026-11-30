CREATE TABLE "hq"."autonomy_policies" (
	"version" integer PRIMARY KEY NOT NULL,
	"config" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "hq"."policy_audit" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "hq"."policy_audit_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"subject" text,
	"reason" text,
	"message" text,
	"detail" jsonb,
	"policy_version" integer
);
--> statement-breakpoint
CREATE TABLE "hq"."readiness_attestations" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"check_id" text NOT NULL,
	"note" text NOT NULL,
	"attested_by" text NOT NULL,
	"attested_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hq"."readiness_probe_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"fulfilled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "hq"."readiness_results" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"check_id" text NOT NULL,
	"status" text NOT NULL,
	"detail" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"data" jsonb,
	"probed_at" timestamp with time zone NOT NULL,
	"recorded_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hq"."readiness_setups" (
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"check_id" text NOT NULL,
	"journey_id" text,
	"item_id" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "readiness_setups_journey_id_slug" CHECK ("hq"."readiness_setups"."journey_id" IS NULL OR "hq"."readiness_setups"."journey_id" ~ '^[a-z0-9][a-z0-9-]{0,39}$')
);
--> statement-breakpoint
ALTER TABLE "hq"."readiness_setups" ADD CONSTRAINT "readiness_setups_item_id_work_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "hq"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "policy_audit_kind_seq_idx" ON "hq"."policy_audit" USING btree ("kind","seq");--> statement-breakpoint
CREATE INDEX "readiness_results_repo_check_probed_idx" ON "hq"."readiness_results" USING btree ("repo","check_id","probed_at");--> statement-breakpoint
CREATE INDEX "readiness_setups_repo_check_idx" ON "hq"."readiness_setups" USING btree ("repo","check_id");