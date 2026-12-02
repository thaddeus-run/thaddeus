-- Lets an admin make a repository public, and gives each organization a place
-- for the key that reads its public repositories. The Worker that runs before
-- this deploy names its columns in every query and never sees the new ones,
-- so it keeps working, and every repository stays private until an admin of
-- the new Worker says otherwise.
--
-- Adding the column and the foreign key needs short locks on tables every
-- Worker query reads. As in 0002, a busy table fails the deploy after five
-- seconds instead of queueing those queries, and the migration rolls back.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "public_reader" (
	"org" text PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"wrapped" "bytea" NOT NULL,
	"root_key_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_reader_did_unique" UNIQUE("did")
);
--> statement-breakpoint
ALTER TABLE "repository" ADD COLUMN "public_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "public_reader" ADD CONSTRAINT "public_reader_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;