CREATE TABLE "hq"."goal_values" (
	"id" text PRIMARY KEY NOT NULL,
	"goal_id" text NOT NULL,
	"value" double precision NOT NULL,
	"note" text,
	"entered_by" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "goal_values_value_finite" CHECK ("hq"."goal_values"."value" NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8))
);
--> statement-breakpoint
CREATE TABLE "hq"."goals" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"metric_label" text NOT NULL,
	"unit" text NOT NULL,
	"baseline" double precision NOT NULL,
	"target" double precision NOT NULL,
	"source" text NOT NULL,
	"state" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "goals_baseline_ne_target" CHECK ("hq"."goals"."baseline" <> "hq"."goals"."target")
);
--> statement-breakpoint
CREATE TABLE "hq"."spec_item_links" (
	"spec_id" text NOT NULL,
	"step_key" text NOT NULL,
	"item_id" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "spec_item_links_pkey" PRIMARY KEY("spec_id","step_key"),
	CONSTRAINT "spec_item_links_item_id_unique" UNIQUE("item_id"),
	CONSTRAINT "spec_item_links_step_key_slug" CHECK ("hq"."spec_item_links"."step_key" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "hq"."spec_refinements" (
	"id" text PRIMARY KEY NOT NULL,
	"spec_id" text NOT NULL,
	"base_version" integer NOT NULL,
	"instructions" text,
	"status" text NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"proposal_id" text,
	"drafted_at" timestamp with time zone,
	CONSTRAINT "spec_refinements_base_version_positive" CHECK ("hq"."spec_refinements"."base_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "hq"."specs" (
	"id" text PRIMARY KEY NOT NULL,
	"goal_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"repo" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "specs_entry_id_unique" UNIQUE("entry_id")
);
--> statement-breakpoint
ALTER TABLE "hq"."goal_values" ADD CONSTRAINT "goal_values_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "hq"."goals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."spec_item_links" ADD CONSTRAINT "spec_item_links_spec_id_specs_id_fk" FOREIGN KEY ("spec_id") REFERENCES "hq"."specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."spec_item_links" ADD CONSTRAINT "spec_item_links_item_id_work_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "hq"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."spec_refinements" ADD CONSTRAINT "spec_refinements_spec_id_specs_id_fk" FOREIGN KEY ("spec_id") REFERENCES "hq"."specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."spec_refinements" ADD CONSTRAINT "spec_refinements_proposal_id_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "hq"."proposals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."specs" ADD CONSTRAINT "specs_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "hq"."goals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."specs" ADD CONSTRAINT "specs_entry_id_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "hq"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "goal_values_goal_at_idx" ON "hq"."goal_values" USING btree ("goal_id","at");--> statement-breakpoint
CREATE INDEX "goals_state_idx" ON "hq"."goals" USING btree ("state");--> statement-breakpoint
CREATE UNIQUE INDEX "spec_refinements_one_requested_idx" ON "hq"."spec_refinements" USING btree ("spec_id") WHERE "hq"."spec_refinements"."status" = 'requested';--> statement-breakpoint
CREATE INDEX "specs_goal_idx" ON "hq"."specs" USING btree ("goal_id");