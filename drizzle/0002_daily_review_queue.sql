CREATE TABLE "daily_pipeline_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"local_date" date NOT NULL,
	"timezone" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"discovery_state" text DEFAULT 'pending' NOT NULL,
	"ingestion_run_id" uuid,
	"new_video_count" integer DEFAULT 0 NOT NULL,
	"asr_attempt_count" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "daily_pipeline_runs_local_date_unique" UNIQUE("local_date"),
	CONSTRAINT "daily_run_status" CHECK ("daily_pipeline_runs"."status" IN ('running','completed','partial','failed')),
	CONSTRAINT "daily_discovery_state" CHECK ("daily_pipeline_runs"."discovery_state" IN ('pending','running','completed','partial','failed','interrupted')),
	CONSTRAINT "daily_new_cap" CHECK ("daily_pipeline_runs"."new_video_count" BETWEEN 0 AND 10),
	CONSTRAINT "daily_asr_cap" CHECK ("daily_pipeline_runs"."asr_attempt_count" BETWEEN 0 AND 10),
	CONSTRAINT "daily_error_code" CHECK ("daily_pipeline_runs"."error_code" IS NULL OR "daily_pipeline_runs"."error_code" ~ '^[a-z][a-z0-9_]{0,79}$')
);
--> statement-breakpoint
CREATE TABLE "daily_review_items" (
	"video_id" integer PRIMARY KEY NOT NULL,
	"first_run_id" uuid NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"asr_state" text DEFAULT 'queued' NOT NULL,
	"attempt_run_id" uuid,
	"attempt_token" uuid,
	"attempted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error_code" text,
	"artifact_sha256" text,
	"model" text,
	"model_revision" text,
	"license_status" text,
	"license_checked_at" timestamp with time zone,
	CONSTRAINT "daily_asr_state" CHECK ("daily_review_items"."asr_state" IN ('queued','running','ready','no_speech','failed','blocked','skipped')),
	CONSTRAINT "daily_license" CHECK ("daily_review_items"."license_status" IS NULL OR "daily_review_items"."license_status" = 'creativeCommon'),
	CONSTRAINT "daily_item_error_code" CHECK ("daily_review_items"."error_code" IS NULL OR "daily_review_items"."error_code" ~ '^[a-z][a-z0-9_]{0,79}$'),
	CONSTRAINT "daily_artifact_hash" CHECK ("daily_review_items"."artifact_sha256" IS NULL OR "daily_review_items"."artifact_sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "daily_pipeline_runs" ADD CONSTRAINT "daily_pipeline_runs_ingestion_run_id_ingestion_runs_id_fk" FOREIGN KEY ("ingestion_run_id") REFERENCES "public"."ingestion_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_review_items" ADD CONSTRAINT "daily_review_items_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_review_items" ADD CONSTRAINT "daily_review_items_first_run_id_daily_pipeline_runs_id_fk" FOREIGN KEY ("first_run_id") REFERENCES "public"."daily_pipeline_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_review_items" ADD CONSTRAINT "daily_review_items_attempt_run_id_daily_pipeline_runs_id_fk" FOREIGN KEY ("attempt_run_id") REFERENCES "public"."daily_pipeline_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "daily_review_queue" ON "daily_review_items" USING btree ("asr_state","enqueued_at","video_id");