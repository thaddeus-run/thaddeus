import { defineConfig } from 'drizzle-kit';

// `moonx hub:db-generate` writes a migration into drizzle/ from the schema.
// Tests and `moonx hub:db-migrate` apply them in order.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/server/db/schema.ts',
  out: './drizzle',
});
