import "./fixtures/isolated-data-dir.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

const dataDirectory = mkdtempSync(join(tmpdir(), "dacs-directory-unavailable-"));
process.env.DACS_DIRECTORY_DATA = dataDirectory;
const store = await import("../src/catalog/store.js");

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1);
const locator = (n: number) => `stor-${n.toString(16).padStart(40, "0")}`;
const fail = (at: string, code: string, retries = 1) => store.recordArtifactFailure(at, "unknown", code, "raw", retries);
const transient = (at: string) => fail(at, "STORAGE_RPC_UNAVAILABLE", 5);
const diagnostic = (at: string) => store.indexerDiagnostics({ deadLetterLocator: at }).deadLetterDiagnostics.items[0];
const isDue = (at: string, now = Date.now()) => store.loadRetryableArtifacts(now).includes(at);
const sql = (query: string, ...values: unknown[]) => {
  const db = new Database(join(dataDirectory, "directory.sqlite"));
  try {
    const statement = db.prepare(query);
    return statement.reader ? statement.all(...values) as Array<Record<string, unknown>> : (statement.run(...values), []);
  } finally { db.close(); }
};

test.beforeEach((t) => {
  sql("DELETE FROM artifacts");
  sql("DELETE FROM dead_letters");
  (t as unknown as import("node:test").TestContext).mock.timers.enable({ apis: ["Date"], now: NOW });
});
test.after(() => rmSync(dataDirectory, { recursive: true, force: true }));

for (const code of ["STORAGE_NOT_FOUND", "STORAGE_NOT_PUBLIC"]) {
  test(`${code} is read again after an hour, doubling to at most a day, and recovers`, (t) => {
    const at = locator(1);
    for (const [index, hours] of [1, 2, 4, 8, 16, 24, 24].entries()) {
      fail(at, code);
      assert.equal(isDue(at, Date.now() + hours * HOUR - 1), false, `failure ${index + 1} waits ${hours} h`);
      assert.equal(isDue(at, Date.now() + hours * HOUR), true, `failure ${index + 1} is due after ${hours} h`);
      assert.equal(diagnostic(at).code, code);
      assert.equal(diagnostic(at).attempts, index + 1);
      assert.equal(diagnostic(at).retryState, "periodic");
      t.mock.timers.tick(hours * HOUR);
    }
    store.recordArtifact({ locator: at, kind: "listing", profile: "dacs-v0.1", owner: "0xowner", observedAt: Date.now(), data: { ok: true } });
    assert.equal(diagnostic(at), undefined);
    assert.equal(isDue(at, Date.now() + 365 * 24 * HOUR), false);
    // A later failure starts again at one hour.
    fail(at, code);
    assert.equal(isDue(at, Date.now() + HOUR), true);
  });

  test(`a legacy ${code} after four outages counts as one prior unavailable answer`, () => {
    const at = locator(2);
    fail(at, code);
    // The old writer counted four transient failures and one unavailable answer together.
    sql("UPDATE artifacts SET retry_count=5, next_retry_at=NULL WHERE locator=?", at);
    sql("UPDATE dead_letters SET attempts=5 WHERE locator=?", at);
    assert.equal(isDue(at), true);
    fail(at, code);
    assert.equal(diagnostic(at).attempts, 2);
    assert.equal(isDue(at, NOW + 2 * HOUR - 1), false);
    assert.equal(isDue(at, NOW + 2 * HOUR), true);
  });
}

test("a locator dead-lettered before these reads were scheduled is due at once", () => {
  fail(locator(2), "STORAGE_NOT_FOUND");
  sql("UPDATE artifacts SET next_retry_at=NULL");
  assert.deepEqual(store.loadRetryableArtifacts(), [locator(2)]);
});

test("transient failures never end the slow schedule, whatever the count before them", (t) => {
  const at = locator(3);
  for (let i = 0; i < 6; i++) fail(at, "STORAGE_NOT_FOUND");
  // The transient failures get their own five attempts, on the fast schedule.
  for (let attempt = 1; attempt <= 4; attempt++) {
    transient(at);
    assert.equal(diagnostic(at), undefined, `transient failure ${attempt} is still being retried`);
    assert.equal(isDue(at, Date.now() + 80_000), true);
  }
  transient(at);
  assert.equal(diagnostic(at).code, "STORAGE_NOT_FOUND", "the node's last answer is kept");
  assert.equal(diagnostic(at).retryState, "periodic");
  t.mock.timers.tick(HOUR);
  assert.equal(isDue(at), true);
  transient(at);
  assert.equal(diagnostic(at), undefined, "the next transient failure starts a new streak");
});

for (const code of ["STORAGE_NOT_FOUND", "STORAGE_NOT_PUBLIC"]) {
  for (const outage of ["STORAGE_RPC_UNAVAILABLE", "STORAGE_INVALID_RESPONSE"]) {
    for (const count of [1, 4, 5, 6, 10]) {
      test(`${code} starts again at one hour after ${count} ${outage}`, () => {
        const at = locator(9);
        const waitsOneHour = (when: string) => {
          assert.equal(isDue(at, Date.now() + HOUR - 1), false, when);
          assert.equal(isDue(at, Date.now() + HOUR), true, when);
        };
        for (let i = 0; i < 6; i++) fail(at, code);
        for (let i = 0; i < count; i++) fail(at, outage, 5);
        if (count % 5 === 0) waitsOneHour("when the transient retries run out");
        fail(at, code);
        assert.equal(diagnostic(at).attempts, 1);
        waitsOneHour("after the next answer");
        fail(at, code);
        assert.equal(isDue(at, Date.now() + 2 * HOUR - 1), false, "and doubles from there");
      });
    }
  }
}

test("a missing answer after transient failures starts at one hour", () => {
  const at = locator(4);
  for (let i = 0; i < 4; i++) transient(at);
  fail(at, "STORAGE_NOT_FOUND");
  assert.equal(diagnostic(at).attempts, 1);
  assert.equal(isDue(at, Date.now() + HOUR), true);
});

test("a missing marker and exhausted transient failures are still not scheduled", () => {
  fail(locator(5), "STORAGE_WITHDRAWAL_MARKER_ABSENT");
  for (let i = 0; i < 5; i++) transient(locator(6));
  for (const at of [locator(5), locator(6)]) {
    assert.equal(diagnostic(at).retryState, "exhausted");
    assert.equal(isDue(at, Date.now() + 365 * 24 * HOUR), false);
  }
  // Also when the locator was missing before.
  fail(locator(7), "STORAGE_NOT_FOUND");
  fail(locator(7), "STORAGE_WITHDRAWAL_MARKER_ABSENT");
  assert.equal(isDue(locator(7), Date.now() + 365 * 24 * HOUR), false);
});

test("a pass reads at most 10 of them, oldest due first, and a backlog is worked through in turn", (t) => {
  const missing = Array.from({ length: 35 }, (_, index) => locator(100 + index));
  for (const at of missing) { fail(at, "STORAGE_NOT_FOUND"); t.mock.timers.tick(1); }
  t.mock.timers.tick(HOUR);
  const read: string[] = [];
  for (let pass = 0; pass < 4; pass++) {
    const batch = store.loadRetryableArtifacts();
    assert.ok(batch.length <= store.UNAVAILABLE_RETRY_READS_PER_PASS);
    for (const at of batch) fail(at, "STORAGE_NOT_FOUND");
    read.push(...batch);
  }
  assert.deepEqual(read, missing);
});

test("they keep their share when transient and rejected retries fill the pass", () => {
  for (let i = 0; i < 120; i++) transient(locator(200 + i));
  for (let i = 0; i < 30; i++) store.recordArtifactFailure(locator(400 + i), "other", "ARTIFACT_REJECTED", "raw", 1);
  for (let i = 0; i < 15; i++) fail(locator(500 + i), "STORAGE_NOT_FOUND");
  const batch = store.loadRetryableArtifacts(Date.now() + 2 * HOUR);
  const count = (from: number, to: number) => batch.filter((at) => at >= locator(from) && at < locator(to)).length;
  assert.equal(batch.length, store.RETRY_READS_PER_PASS);
  assert.deepEqual([count(200, 400), count(400, 500), count(500, 600)], [70, 20, 10]);
});

test("a locator whose content was rejected stays in the rejected class", () => {
  const at = locator(8);
  fail(at, "STORAGE_NOT_FOUND");
  store.recordArtifactFailure(at, "other", "ARTIFACT_REJECTED", "raw", 1);
  fail(at, "STORAGE_NOT_FOUND");
  assert.equal(diagnostic(at), undefined);
  assert.deepEqual(sql("SELECT status, rejection_count FROM artifacts WHERE locator=?", at), [{ status: "retry", rejection_count: 1 }]);
});
