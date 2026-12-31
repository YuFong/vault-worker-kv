import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { StorageService } from '../src/services/storage';

const required = ['webauthn_credentials', 'webauthn_challenges', 'auth_requests', 'totp_login_replays'];

function fixture(ctx: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  ctx.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'offline', key: 'offline' }));
  const queries: string[] = [];
  const db = {
    prepare(sql: string) {
      queries.push(sql);
      const stmt = sqlite.prepare(sql);
      let args: string[] = [];
      return {
        bind(...values: string[]) { args = values; return this; },
        async run() { return stmt.run(...args); },
        async first() { return stmt.get(...args) ?? null; },
        async all() { return { results: stmt.all(...args) }; },
      };
    },
  } as unknown as D1Database;
  const storage = new StorageService(db);
  async function coldStart() {
    // Simulate a fresh isolate against the same persistent database.
    Reflect.set(StorageService, 'schemaVerified', false);
    queries.length = 0;
    await storage.initializeDatabase();
  }
  return { sqlite, storage, queries, coldStart };
}

test('fresh install, current schema and warm isolate', async (ctx) => {
  const { sqlite, storage, queries, coldStart } = fixture(ctx);
  await coldStart();
  for (const name of required) sqlite.prepare('SELECT 1 FROM ' + name + ' LIMIT 0');
  assert.ok(await storage.getConfigValue('schema.version'));
  await coldStart();
  assert.equal(queries.filter(sql => sql.includes('pragma_table_list')).length, 1);
  assert.ok(!queries.some(sql => /sqlite_master|sqlite_schema|ALTER TABLE|INSERT INTO config/i.test(sql)));
  queries.length = 0;
  await storage.initializeDatabase();
  assert.deepEqual(queries, []);
});

test('outdated version reruns migrations even with all required tables present', async (ctx) => {
  const { storage, coldStart } = fixture(ctx);
  await coldStart();
  const current = await storage.getConfigValue('schema.version');
  await storage.setConfigValue('schema.version', 'old');
  await coldStart();
  assert.equal(await storage.getConfigValue('schema.version'), current);
});

for (const name of required) {
  test('current version still repairs missing ' + name, async (ctx) => {
    const { sqlite, coldStart } = fixture(ctx);
    await coldStart();
    sqlite.exec('DROP TABLE ' + name);
    await coldStart();
    sqlite.prepare('SELECT 1 FROM ' + name + ' LIMIT 0');
  });
}
