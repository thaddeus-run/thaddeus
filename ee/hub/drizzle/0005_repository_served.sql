-- Building the index takes a lock against repository writes. As in 0004,
-- let a busy table fail the migration so the deploy can retry.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "repository_served_idx" ON "repository" USING btree ("org","name") WHERE "repository"."cutover_at" is not null and "repository"."withdrawn_at" is null;
