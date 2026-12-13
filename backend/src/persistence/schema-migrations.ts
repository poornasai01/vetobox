import type { DatabaseSync } from "node:sqlite";

import { APPLICATION_SCHEMA_SQL } from "./application-schema.js";

export interface SchemaMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = Object.freeze([
  Object.freeze({
    version: 1,

    name: "initialize_schema_metadata",

    sql: `
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY
            CHECK (version > 0),

          name TEXT NOT NULL UNIQUE
            CHECK (length(trim(name)) > 0),

          applied_at TEXT NOT NULL
            DEFAULT (
              strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            )
        ) STRICT;
            `,
  }),

  Object.freeze({
    version: 2,

    name: "create_application_tables",

    sql: APPLICATION_SCHEMA_SQL,
  }),
  Object.freeze({
    version: 3,
    name: "attribute_external_executions",
    sql: `ALTER TABLE executions ADD COLUMN connection_id TEXT
      CHECK (connection_id IS NULL OR length(connection_id) = 36);`,
  }),
]);

export const CURRENT_SCHEMA_VERSION = SCHEMA_MIGRATIONS.length;

export function readSchemaVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get();

  const version = row?.user_version;

  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    throw new Error("Invalid SQLite schema version");
  }

  return version;
}

function validateMigrationDefinitions(
  migrations: readonly SchemaMigration[],
): void {
  const names = new Set<string>();

  for (const [index, migration] of migrations.entries()) {
    if (
      migration.version !== index + 1 ||
      migration.version > 2_147_483_647 ||
      typeof migration.name !== "string" ||
      migration.name.trim().length === 0 ||
      typeof migration.sql !== "string" ||
      migration.sql.trim().length === 0
    ) {
      throw new Error("Invalid schema migration definition");
    }

    if (names.has(migration.name)) {
      throw new Error("Duplicate schema migration name");
    }

    names.add(migration.name);
  }
}

function verifyMigrationHistory(
  database: DatabaseSync,

  migrations: readonly SchemaMigration[],

  version: number,
): void {
  if (version === 0) {
    return;
  }

  const rows = database
    .prepare(
      `
      SELECT version, name
      FROM schema_migrations
      ORDER BY version ASC
    `,
    )
    .all();

  if (rows.length !== version) {
    throw new Error("Inconsistent SQLite migration history");
  }

  for (const [index, row] of rows.entries()) {
    const expected = migrations[index];

    if (
      !expected ||
      row.version !== expected.version ||
      row.name !== expected.name
    ) {
      throw new Error("Inconsistent SQLite migration history");
    }
  }
}

export function initializeSchema(
  database: DatabaseSync,

  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): number {
  validateMigrationDefinitions(migrations);

  database.exec("BEGIN IMMEDIATE");

  try {
    const currentVersion = readSchemaVersion(database);

    if (currentVersion > migrations.length) {
      throw new Error("Unsupported SQLite schema version");
    }

    verifyMigrationHistory(
      database,

      migrations,

      currentVersion,
    );

    for (const migration of migrations) {
      if (migration.version <= currentVersion) {
        continue;
      }

      database.exec(migration.sql);

      database
        .prepare(
          `
          INSERT INTO schema_migrations (
            version,
            name
          )
          VALUES (?, ?)
        `,
        )
        .run(
          migration.version,

          migration.name,
        );

      database.exec(`PRAGMA user_version = ${migration.version}`);
    }

    verifyMigrationHistory(
      database,

      migrations,

      migrations.length,
    );

    const violations = database.prepare("PRAGMA foreign_key_check").all();

    if (violations.length > 0) {
      throw new Error("SQLite foreign key integrity check failed");
    }

    database.exec("COMMIT");

    return migrations.length;
  } catch (error) {
    database.exec("ROLLBACK");

    throw error;
  }
}
