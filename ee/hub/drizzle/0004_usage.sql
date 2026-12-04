-- Adds the usage limits an operator sets with `moonx hub:limits` and the
-- tables that keep a daily copy of each organization's usage. It adds four
-- tables and changes none, so the Worker that runs before this deploy keeps
-- working.
--
-- The foreign keys take short locks on "organization" and "user", which every
-- Worker query reads. As in 0002 and 0003, a busy table fails the deploy after
-- five seconds instead of queueing those queries, and the migration rolls
-- back.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "organization_limit" (
	"org" text PRIMARY KEY NOT NULL,
	"storage_bytes" bigint,
	"transfer_bytes" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_storage_day" (
	"org" text NOT NULL,
	"day" date NOT NULL,
	"scope" text NOT NULL,
	"bytes" bigint NOT NULL,
	"records" bigint NOT NULL,
	CONSTRAINT "usage_storage_day_org_day_scope_pk" PRIMARY KEY("org","day","scope")
);
--> statement-breakpoint
CREATE TABLE "usage_transfer_day" (
	"org" text NOT NULL,
	"day" date NOT NULL,
	"who" text NOT NULL,
	"received" bigint NOT NULL,
	"sent" bigint NOT NULL,
	"requests" bigint NOT NULL,
	CONSTRAINT "usage_transfer_day_org_day_who_pk" PRIMARY KEY("org","day","who")
);
--> statement-breakpoint
CREATE TABLE "user_limit" (
	"user_id" text PRIMARY KEY NOT NULL,
	"transfer_bytes" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_limit" ADD CONSTRAINT "organization_limit_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_storage_day" ADD CONSTRAINT "usage_storage_day_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_transfer_day" ADD CONSTRAINT "usage_transfer_day_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_limit" ADD CONSTRAINT "user_limit_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
