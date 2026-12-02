-- Gives every organization a tenant ID beside its handle, and points members,
-- repositories and session credentials at the ID. Written by hand: the deploy
-- runs it on a database with rows, in one transaction, minutes before the new
-- Worker. Every existing organization takes its handle as its ID, which is
-- the name its tenant object already has, so the old Worker keeps working.
--
-- The ALTERs below need locks on tables every Worker query reads. Waiting for
-- a lock would queue each of those queries behind the ALTER and stall the
-- site, so a busy table fails the deploy after five seconds instead, and the
-- whole migration rolls back. Running the deploy again is safe.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "id" text;--> statement-breakpoint
UPDATE "organization" SET "id" = "handle";--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "member" DROP CONSTRAINT "member_org_organization_handle_fk";--> statement-breakpoint
ALTER TABLE "repository" DROP CONSTRAINT "repository_org_organization_handle_fk";--> statement-breakpoint
ALTER TABLE "organization" DROP CONSTRAINT "organization_pkey";--> statement-breakpoint
-- The handle was required as the primary key. This keeps it required on its
-- own, and does nothing where the column is already NOT NULL.
ALTER TABLE "organization" ALTER COLUMN "handle" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD PRIMARY KEY ("id");--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_handle_unique" UNIQUE("handle");--> statement-breakpoint
-- session_credential had no foreign key, so it may name an organization that
-- is gone. Those credentials are of no use and would block the new key.
DELETE FROM "session_credential" WHERE "org" NOT IN (SELECT "id" FROM "organization");--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repository" ADD CONSTRAINT "repository_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_credential" ADD CONSTRAINT "session_credential_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "retired_handle" (
	"handle" text PRIMARY KEY NOT NULL,
	"org" text NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "retired_handle" ADD CONSTRAINT "retired_handle_org_organization_id_fk" FOREIGN KEY ("org") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
