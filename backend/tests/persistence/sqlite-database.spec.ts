import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { existsSync, mkdtempSync, rmSync } from "node:fs";

import { tmpdir } from "node:os";

import { join } from "node:path";

import { DatabaseSync } from "node:sqlite";

import {
  SqliteDatabase,
  SQLITE_BUSY_TIMEOUT_MS,
} from "../../src/persistence/sqlite-database.js";

import {
  CURRENT_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  initializeSchema,
  readSchemaVersion,
  type SchemaMigration,
} from "../../src/persistence/schema-migrations.js";

describe("SQLite database foundation", () => {
  let database: SqliteDatabase;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });
  });

  afterEach(() => {
    database.close();
  });

  it("opens an isolated in-memory database", () => {
    expect(database.path).toBe(":memory:");

    expect(database.closed).toBe(false);

    expect(
      database.connection.prepare("SELECT 1 AS value").get(),
    ).toMatchObject({
      value: 1,
    });
  });

  it("initializes the current schema version", () => {
    expect(database.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("creates the schema migration history", () => {
    const migrations = database.connection
      .prepare(
        `
        SELECT version, name, applied_at
FROM schema_migrations
ORDER BY version ASC
      `,
      )
      .all();

    expect(migrations).toMatchObject(
      SCHEMA_MIGRATIONS.map(({ version, name }) => ({
        version,

        name,

        applied_at: expect.any(String),
      })),
    );
  });

  it("enforces foreign keys", () => {
    expect(
      database.connection.prepare("PRAGMA foreign_keys").get(),
    ).toMatchObject({
      foreign_keys: 1,
    });
  });

  it("rejects references to nonexistent parent records", () => {
    database.connection.exec(`
      CREATE TABLE test_parents (
        id INTEGER PRIMARY KEY
      ) STRICT;

      CREATE TABLE test_children (
        id INTEGER PRIMARY KEY,

        parent_id INTEGER NOT NULL
          REFERENCES test_parents(id)
      ) STRICT;
    `);

    expect(() =>
      database.connection
        .prepare(
          `
          INSERT INTO test_children (id, parent_id)
          VALUES (?, ?)
        `,
        )
        .run(1, 999),
    ).toThrow();

    expect(
      database.connection
        .prepare(
          `
          SELECT COUNT(*) AS count
          FROM test_children
        `,
        )
        .get(),
    ).toMatchObject({
      count: 0,
    });
  });

  it("configures the expected busy timeout", () => {
    expect(
      database.connection.prepare("PRAGMA busy_timeout").get(),
    ).toMatchObject({
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
  });

  it("disables trusted schema execution", () => {
    expect(
      database.connection.prepare("PRAGMA trusted_schema").get(),
    ).toMatchObject({
      trusted_schema: 0,
    });
  });

  it("configures full synchronous durability", () => {
    expect(
      database.connection.prepare("PRAGMA synchronous").get(),
    ).toMatchObject({
      synchronous: 2,
    });
  });

  it("uses memory journaling for in-memory databases", () => {
    expect(
      database.connection.prepare("PRAGMA journal_mode").get(),
    ).toMatchObject({
      journal_mode: "memory",
    });
  });

  it("keeps separate in-memory databases isolated", () => {
    const second = new SqliteDatabase({
      path: ":memory:",
    });

    try {
      database.connection.exec(`
        CREATE TABLE isolated_records (
          id INTEGER PRIMARY KEY
        ) STRICT;
      `);

      expect(() =>
        second.connection.prepare("SELECT * FROM isolated_records").all(),
      ).toThrow();
    } finally {
      second.close();
    }
  });

  it("supports repeated schema initialization", () => {
    expect(initializeSchema(database.connection)).toBe(CURRENT_SCHEMA_VERSION);

    expect(initializeSchema(database.connection)).toBe(CURRENT_SCHEMA_VERSION);

    expect(
      database.connection
        .prepare(
          `
          SELECT COUNT(*) AS count
          FROM schema_migrations
        `,
        )
        .get(),
    ).toMatchObject({
      count: CURRENT_SCHEMA_VERSION,
    });
  });

  it("rejects duplicate migration names", () => {
    expect(() =>
      database.connection
        .prepare(
          `
          INSERT INTO schema_migrations (
            version,
            name
          )
          VALUES (?, ?)
        `,
        )
        .run(2, "initialize_schema_metadata"),
    ).toThrow();
  });

  it("rejects nonpositive migration versions", () => {
    expect(() =>
      database.connection
        .prepare(
          `
          INSERT INTO schema_migrations (
            version,
            name
          )
          VALUES (?, ?)
        `,
        )
        .run(0, "invalid_version"),
    ).toThrow();
  });

  it("rejects empty migration names", () => {
    expect(() =>
      database.connection
        .prepare(
          `
          INSERT INTO schema_migrations (
            version,
            name
          )
          VALUES (?, ?)
        `,
        )
        .run(2, " "),
    ).toThrow();
  });

  it("closes connections idempotently", () => {
    database.close();

    expect(database.closed).toBe(true);

    expect(() => database.close()).not.toThrow();
  });

  it("rejects connection access after closure", () => {
    database.close();

    expect(() => database.connection).toThrow("SQLite database is closed");

    expect(() => database.schemaVersion).toThrow("SQLite database is closed");
  });

  it.each(["", " ", "\0"])("rejects invalid database path %j", (path) => {
    expect(() => new SqliteDatabase({ path })).toThrow(
      "Invalid SQLite database path",
    );
  });
});

describe("File-backed SQLite persistence", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "vetobox-sqlite-"));
  });

  afterEach(() => {
    rmSync(directory, {
      recursive: true,

      force: true,
    });
  });

  it("creates the database parent directory automatically", () => {
    const path = join(
      directory,

      "nested",

      "vetobox.sqlite",
    );

    const database = new SqliteDatabase({
      path,
    });

    try {
      expect(existsSync(path)).toBe(true);

      expect(database.path).toBe(path);
    } finally {
      database.close();
    }
  });

  it("enables WAL for file-backed databases", () => {
    const database = new SqliteDatabase({
      path: join(directory, "vetobox.sqlite"),
    });

    try {
      expect(
        database.connection.prepare("PRAGMA journal_mode").get(),
      ).toMatchObject({
        journal_mode: "wal",
      });
    } finally {
      database.close();
    }
  });

  it("preserves data and migration history after reopening", () => {
    const path = join(
      directory,

      "vetobox.sqlite",
    );

    const first = new SqliteDatabase({
      path,
    });

    try {
      first.connection.exec(`
        CREATE TABLE persistence_probe (
          id INTEGER PRIMARY KEY,

          value TEXT NOT NULL
        ) STRICT;
      `);

      first.connection
        .prepare(
          `
          INSERT INTO persistence_probe (
            id,
            value
          )
          VALUES (?, ?)
        `,
        )
        .run(1, "persisted-value");
    } finally {
      first.close();
    }

    const second = new SqliteDatabase({
      path,
    });

    try {
      expect(second.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

      expect(
        second.connection
          .prepare(
            `
            SELECT value
            FROM persistence_probe
            WHERE id = ?
          `,
          )
          .get(1),
      ).toMatchObject({
        value: "persisted-value",
      });

      expect(
        second.connection
          .prepare(
            `
            SELECT COUNT(*) AS count
            FROM schema_migrations
          `,
          )
          .get(),
      ).toMatchObject({
        count: CURRENT_SCHEMA_VERSION,
      });
    } finally {
      second.close();
    }
  });

  it("rejects databases created by a newer schema version", () => {
    const path = join(
      directory,

      "future.sqlite",
    );

    const raw = new DatabaseSync(path);

    try {
      raw.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    } finally {
      raw.close();
    }

    expect(() => new SqliteDatabase({ path })).toThrow(
      "Unsupported SQLite schema version",
    );
  });
});

const VERSION_ONE_MIGRATIONS = SCHEMA_MIGRATIONS.slice(0, 1);

describe("Transactional schema migrations", () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(":memory:");

    database.exec("PRAGMA foreign_keys = ON");
  });

  afterEach(() => {
    database.close();
  });

  it("starts with version zero before initialization", () => {
    expect(readSchemaVersion(database)).toBe(0);
  });

  it("initializes a fresh database", () => {
    expect(initializeSchema(database)).toBe(CURRENT_SCHEMA_VERSION);

    expect(readSchemaVersion(database)).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("upgrades version two executions without assigning historical runs to agents", () => {
    initializeSchema(database, SCHEMA_MIGRATIONS.slice(0, 2));
    database
      .prepare(
        "INSERT INTO executions (id, session_id, status, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("old", "guest", "CREATED", "2026-01-01T00:00:00Z");
    expect(initializeSchema(database)).toBe(3);
    expect(
      database
        .prepare("SELECT connection_id FROM executions WHERE id = ?")
        .get("old"),
    ).toEqual({ connection_id: null });
  });

  it("applies only outstanding migrations", () => {
    initializeSchema(database, VERSION_ONE_MIGRATIONS);

    const migrations: SchemaMigration[] = [
      ...VERSION_ONE_MIGRATIONS,

      {
        version: 2,

        name: "create_migration_probe",

        sql: `
          CREATE TABLE migration_probe (
            id INTEGER PRIMARY KEY
          ) STRICT;
        `,
      },
    ];

    expect(initializeSchema(database, migrations)).toBe(2);

    expect(initializeSchema(database, migrations)).toBe(2);

    expect(
      database
        .prepare(
          `
          SELECT version, name
          FROM schema_migrations
          ORDER BY version
        `,
        )
        .all(),
    ).toMatchObject([
      {
        version: 1,

        name: "initialize_schema_metadata",
      },
      {
        version: 2,

        name: "create_migration_probe",
      },
    ]);
  });

  it("rolls back failed migrations without advancing the version", () => {
    initializeSchema(database, VERSION_ONE_MIGRATIONS);

    const migrations: SchemaMigration[] = [
      ...VERSION_ONE_MIGRATIONS,

      {
        version: 2,

        name: "failing_migration",

        sql: `
          CREATE TABLE rollback_probe (
            id INTEGER PRIMARY KEY
          ) STRICT;

          INSERT INTO missing_table (id)
          VALUES (1);
        `,
      },
    ];

    expect(() => initializeSchema(database, migrations)).toThrow();

    expect(readSchemaVersion(database)).toBe(1);

    expect(
      database
        .prepare(
          `
          SELECT COUNT(*) AS count
          FROM schema_migrations
        `,
        )
        .get(),
    ).toMatchObject({
      count: 1,
    });

    expect(
      database
        .prepare(
          `
          SELECT name
          FROM sqlite_master
          WHERE type = 'table'
            AND name = 'rollback_probe'
        `,
        )
        .get(),
    ).toBeUndefined();
  });

  it("rolls back fresh initialization if a later migration fails", () => {
    const migrations: SchemaMigration[] = [
      ...VERSION_ONE_MIGRATIONS,

      {
        version: 2,

        name: "invalid_fresh_migration",

        sql: "INVALID SQL STATEMENT;",
      },
    ];

    expect(() => initializeSchema(database, migrations)).toThrow();

    expect(readSchemaVersion(database)).toBe(0);

    expect(
      database
        .prepare(
          `
          SELECT name
          FROM sqlite_master
          WHERE name = 'schema_migrations'
        `,
        )
        .get(),
    ).toBeUndefined();
  });

  it("rejects nonsequential migration definitions", () => {
    const migrations: SchemaMigration[] = [
      ...VERSION_ONE_MIGRATIONS,

      {
        version: 3,

        name: "missing_version",

        sql: "SELECT 1;",
      },
    ];

    expect(() => initializeSchema(database, migrations)).toThrow(
      "Invalid schema migration definition",
    );

    expect(readSchemaVersion(database)).toBe(0);
  });

  it("rejects duplicate migration definitions", () => {
    const migrations: SchemaMigration[] = [
      ...VERSION_ONE_MIGRATIONS,

      {
        version: 2,

        name: SCHEMA_MIGRATIONS[0]!.name,

        sql: "SELECT 1;",
      },
    ];

    expect(() => initializeSchema(database, migrations)).toThrow(
      "Duplicate schema migration name",
    );
  });

  it("rejects inconsistent migration history", () => {
    initializeSchema(database);

    database.exec(`
      DELETE FROM schema_migrations
      WHERE version = 1;
    `);

    expect(() => initializeSchema(database)).toThrow(
      "Inconsistent SQLite migration history",
    );
  });

  it("rejects altered historical migration names", () => {
    initializeSchema(database);

    database.exec(`
      UPDATE schema_migrations
      SET name = 'altered_name'
      WHERE version = 1;
    `);

    expect(() => initializeSchema(database)).toThrow(
      "Inconsistent SQLite migration history",
    );
  });

  it("rejects foreign key integrity violations during initialization", () => {
    initializeSchema(database);

    database.exec(`
      PRAGMA foreign_keys = OFF;

      CREATE TABLE invalid_parents (
        id INTEGER PRIMARY KEY
      ) STRICT;

      CREATE TABLE invalid_children (
        id INTEGER PRIMARY KEY,

        parent_id INTEGER NOT NULL
          REFERENCES invalid_parents(id)
      ) STRICT;

      INSERT INTO invalid_children (id, parent_id)
      VALUES (1, 999);

      PRAGMA foreign_keys = ON;
    `);

    expect(() => initializeSchema(database)).toThrow(
      "SQLite foreign key integrity check failed",
    );

    expect(readSchemaVersion(database)).toBe(CURRENT_SCHEMA_VERSION);
  });
});
