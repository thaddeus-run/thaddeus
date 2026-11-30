import type { Grant } from '@thaddeus.run/authority';
import {
  boolean,
  customType,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// The product database: who signs in, which keys they linked, which
// organizations exist and who may do what in them. Repository contents and
// the authority's records live in the tenant objects, never here.

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

const time = (name: string) => timestamp(name, { withTimezone: true });

// Better Auth's own tables. The property names are the field names Better Auth
// asks its Drizzle adapter for, so they stay camelCase.
export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: time('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // When the session last made a request, for the one-hour idle limit.
    lastSeenAt: time('last_seen_at'),
  },
  (t) => [index('session_user_idx').on(t.userId)]
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: time('access_token_expires_at'),
    refreshTokenExpiresAt: time('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: time('created_at').notNull().defaultNow(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [index('account_user_idx').on(t.userId)]
);

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
});

// The key ThadHub holds for a user's web sessions (ADR 0007), wrapped by the
// root key provider. One per user.
export const webKeys = pgTable('web_key', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  did: text('did').notNull().unique(),
  wrapped: bytea('wrapped').notNull(),
  rootKeyId: text('root_key_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

// A machine key a user linked with `thaddeus hub login`. Only the public half
// is known here.
export const linkedKeys = pgTable(
  'linked_key',
  {
    did: text('did').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    machine: text('machine').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [index('linked_key_user_idx').on(t.userId)]
);

// An organization. Its handle is also the name of the tenant behind it.
export const organizations = pgTable('organization', {
  handle: text('handle').primaryKey(),
  name: text('name').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
});

// Who belongs to an organization and what they may do. The tenant's policy is
// derived from these rows after every change.
export const members = pgTable(
  'member',
  {
    org: text('org')
      .notNull()
      .references(() => organizations.handle, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    admin: boolean('admin').notNull().default(false),
    grants: jsonb('grants').$type<Grant[]>().notNull().default([]),
  },
  (t) => [
    primaryKey({ columns: [t.org, t.userId] }),
    index('member_user_idx').on(t.userId),
  ]
);

// A repository migrated into an organization, and where it came from.
export const repositories = pgTable(
  'repository',
  {
    org: text('org')
      .notNull()
      .references(() => organizations.handle, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    sourceServer: text('source_server').notNull(),
    sourceRepo: text('source_repo').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
    // Set when the migration cuts over; until then the repository is only
    // being moved in and is not shown.
    cutoverAt: time('cutover_at'),
    withdrawnAt: time('withdrawn_at'),
  },
  (t) => [primaryKey({ columns: [t.org, t.name] })]
);

// The session credential a web session holds for one organization's tenant.
// A credential is bound to one tenant, so a session has one per organization.
export const sessionCredentials = pgTable(
  'session_credential',
  {
    sessionId: text('session_id').notNull(),
    org: text('org').notNull(),
    token: text('token').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.org] })]
);

// One `thaddeus hub login` in progress. The device code is stored only as its
// SHA-256, and a code works once within ten minutes.
export const linkRequests = pgTable('link_request', {
  deviceCodeHash: text('device_code_hash').primaryKey(),
  userCode: text('user_code').notNull().unique(),
  did: text('did').notNull(),
  machine: text('machine').notNull(),
  approvedBy: text('approved_by'),
  expiresAt: time('expires_at').notNull(),
  usedAt: time('used_at'),
});
