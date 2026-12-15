// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOpenCodeModelCatalogCacheKey } from '../OpenCodeModelCatalogService';

describe('OpenCodeModelCatalogService', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-oc-catalog-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('invalidates the cache key when OpenCode 2 sqlite credentials change, not on message inserts', async () => {
    const dbPath = path.join(rootDir, 'opencode.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE credential (
        id TEXT PRIMARY KEY,
        integration_id TEXT,
        label TEXT,
        value TEXT,
        active INTEGER,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, body TEXT);
    `);

    const makeKey = () => createOpenCodeModelCatalogCacheKey({
      enhancedPath: '',
      configPath: path.join(rootDir, 'opencode.json'),
      xdgDataHome: rootDir,
      openCodeDbOverride: dbPath,
      workspacePath: rootDir,
    });

    const before = await makeKey();

    // Unrelated chat messages should NOT invalidate the model catalog cache key
    db.prepare('INSERT INTO message VALUES (?, ?)').run('m1', 'hello');
    const afterMessage = await makeKey();
    expect(afterMessage).toBe(before);

    // Adding a credential MUST invalidate the cache key immediately
    db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'c1', 'opencode', 'Personal', '{"type":"oauth"}', 1, 100, 100
    );
    const afterLogin = await makeKey();
    expect(afterLogin).not.toBe(before);

    db.close();
  });
});
