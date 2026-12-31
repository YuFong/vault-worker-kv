import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { StorageService } from '../src/services/storage';

const required = ['webauthn_credentials', 'webauthn_challenges', 'auth_requests', 'totp_login_replays'];

function fixture(ctx: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(() => sqlite.close());
  const provision = ctx.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'offline', key: 'offline' }));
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
  return { sqlite, storage, queries, coldStart, provision, db };
}

test('fresh install, current schema and warm isolate', async (ctx) => {
  const { sqlite, storage, queries, coldStart, provision } = fixture(ctx);
  await coldStart();
  assert.equal(provision.mock.callCount(), 1);
  for (const name of required) sqlite.prepare('SELECT 1 FROM ' + name + ' LIMIT 0');
  assert.ok(await storage.getConfigValue('schema.version'));
  await coldStart();
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^SELECT .*pragma_table_list/);
  assert.doesNotMatch(queries[0], /sqlite_master|sqlite_schema/i);
  assert.equal(provision.mock.callCount(), 1);
  queries.length = 0;
  await storage.initializeDatabase();
  assert.deepEqual(queries, []);
});

test('a missing or blank push setting gets repaired without rerunning migrations', async (ctx) => {
  const { sqlite, queries, coldStart, provision } = fixture(ctx);
  await coldStart();
  sqlite.exec("DELETE FROM config WHERE key = 'push.installation.id'");
  await coldStart();
  assert.equal(provision.mock.callCount(), 2);
  assert.ok(!queries.some(sql => /CREATE TABLE|ALTER TABLE/i.test(sql)));
  sqlite.exec("UPDATE config SET value = '  ' WHERE key = 'push.installation.key'");
  await coldStart();
  assert.equal(provision.mock.callCount(), 3);
  await coldStart();
  assert.equal(queries.length, 1);
  assert.equal(provision.mock.callCount(), 3);
});

test('unexpected D1 failure does not start migration or mark the isolate ready', async (ctx) => {
  const { db, queries, coldStart, storage } = fixture(ctx);
  await coldStart();
  const failure = ctx.mock.method(db, 'prepare', () => { throw new Error('D1_ERROR: unavailable'); });
  await assert.rejects(coldStart(), /unavailable/);
  assert.equal(failure.mock.callCount(), 1);
  failure.mock.restore();
  await storage.initializeDatabase();
  assert.equal(queries.length, 1);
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
