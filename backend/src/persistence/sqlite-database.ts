import { mkdirSync } from "node:fs";

import { dirname, resolve } from "node:path";

import { DatabaseSync } from "node:sqlite";

import { initializeSchema, readSchemaVersion } from "./schema-migrations.js";

export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface SqliteDatabaseOptions {
  readonly path: string;
}

export class SqliteDatabase {
  readonly #database: DatabaseSync;

  readonly #path: string;

  #closed = false;

  constructor(options: SqliteDatabaseOptions) {
    if (
      typeof options.path !== "string" ||
      options.path.trim().length === 0 ||
      options.path.includes("\0")
    ) {
      throw new Error("Invalid SQLite database path");
    }

    const inMemory = options.path === ":memory:";

    this.#path = inMemory ? ":memory:" : resolve(options.path);

    if (!inMemory) {
      mkdirSync(
        dirname(this.#path),

        {
          recursive: true,
          mode: 0o700,
        },
      );
    }

    const database = new DatabaseSync(this.#path);

    try {
      database.exec("PRAGMA foreign_keys = ON");

      database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);

      database.exec("PRAGMA trusted_schema = OFF");

      if (inMemory) {
        database.exec("PRAGMA journal_mode = MEMORY");
      } else {
        const journalMode = database.prepare("PRAGMA journal_mode = WAL").get();

        if (journalMode?.journal_mode !== "wal") {
          throw new Error("SQLite WAL mode could not be enabled");
        }
      }

      database.exec("PRAGMA synchronous = FULL");

      const foreignKeys = database.prepare("PRAGMA foreign_keys").get();

      if (foreignKeys?.foreign_keys !== 1) {
        throw new Error("SQLite foreign key enforcement is unavailable");
      }

      initializeSchema(database);
    } catch (error) {
      database.close();

      throw error;
    }

    this.#database = database;
  }

  get path(): string {
    return this.#path;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get connection(): DatabaseSync {
    this.#assertOpen();

    return this.#database;
  }

  get schemaVersion(): number {
    this.#assertOpen();

    return readSchemaVersion(this.#database);
  }

  close(): void {
    if (this.#closed) {
      return;
    }

    this.#database.close();

    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("SQLite database is closed");
    }
  }
}
