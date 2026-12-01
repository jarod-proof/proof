CREATE TABLE "hq"."design_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"design_id" text NOT NULL,
	"number" integer NOT NULL,
	"version_number" integer NOT NULL,
	"anchor_x" integer,
	"anchor_y" integer,
	"body" text NOT NULL,
	"author_type" text NOT NULL,
	"author_id" text NOT NULL,
	"status" text NOT NULL,
	"resolved_in_version" integer,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "design_comments_design_number_unique" UNIQUE("design_id","number"),
	CONSTRAINT "design_comments_number_positive" CHECK ("hq"."design_comments"."number" >= 1),
	CONSTRAINT "design_comments_anchor_range" CHECK (("hq"."design_comments"."anchor_x" IS NULL) = ("hq"."design_comments"."anchor_y" IS NULL) AND ("hq"."design_comments"."anchor_x" IS NULL OR ("hq"."design_comments"."anchor_x" BETWEEN 0 AND 100 AND "hq"."design_comments"."anchor_y" BETWEEN 0 AND 100)))
);
--> statement-breakpoint
CREATE TABLE "hq"."design_replies" (
	"id" text PRIMARY KEY NOT NULL,
	"comment_id" text NOT NULL,
	"body" text NOT NULL,
	"author_type" text NOT NULL,
	"author_id" text NOT NULL,
	"in_version" integer,
	"asks_founder" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hq"."design_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"design_id" text NOT NULL,
	"number" integer NOT NULL,
	"branch" text NOT NULL,
	"head_sha" text NOT NULL,
	"pr_head_sha" text,
	"summary" text NOT NULL,
	"content" text,
	"size_bytes" integer NOT NULL,
	"pr_number" integer,
	"pr_state" text,
	"merged_at" timestamp with time zone,
	"accepted_by" text,
	"accepted_at" timestamp with time zone,
	"accepted_head_sha" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "design_versions_design_number_unique" UNIQUE("design_id","number"),
	CONSTRAINT "design_versions_branch_unique" UNIQUE("branch"),
	CONSTRAINT "design_versions_number_positive" CHECK ("hq"."design_versions"."number" >= 1),
	CONSTRAINT "design_versions_size_bytes_nonneg" CHECK ("hq"."design_versions"."size_bytes" >= 0),
	CONSTRAINT "design_versions_content_max_bytes" CHECK ("hq"."design_versions"."content" IS NULL OR octet_length("hq"."design_versions"."content") <= 200000)
);
--> statement-breakpoint
CREATE TABLE "hq"."designs" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"repo" text NOT NULL,
	"name" text NOT NULL,
	"extension" text NOT NULL,
	"brief" text,
	"spec_id" text,
	"revision_requested_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "designs_repo_slug_unique" UNIQUE("repo","slug"),
	CONSTRAINT "designs_slug_format" CHECK ("hq"."designs"."slug" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$')
);
--> statement-breakpoint
ALTER TABLE "hq"."design_comments" ADD CONSTRAINT "design_comments_design_id_designs_id_fk" FOREIGN KEY ("design_id") REFERENCES "hq"."designs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."design_replies" ADD CONSTRAINT "design_replies_comment_id_design_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "hq"."design_comments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."design_versions" ADD CONSTRAINT "design_versions_design_id_designs_id_fk" FOREIGN KEY ("design_id") REFERENCES "hq"."designs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hq"."designs" ADD CONSTRAINT "designs_spec_id_specs_id_fk" FOREIGN KEY ("spec_id") REFERENCES "hq"."specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "design_replies_comment_idx" ON "hq"."design_replies" USING btree ("comment_id");