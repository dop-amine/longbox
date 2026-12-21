// Run: node test/health.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

async function start(t, sha) {
  const dir = await mkdtemp(join(tmpdir(), "longbox-health-"));
  const child = spawn(process.execPath, [SERVER], {
    env: { PORT: "0", DATA_DIR: dir, GIT_SHA: sha },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  t.after(async () => {
    clearTimeout(timer);
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  });
  for await (const line of createInterface({ input: child.stdout })) {
    const match = line.match(/^listening on :(\d+)/);
    if (match) {
      clearTimeout(timer);
      const get = (path, method = "GET") => fetch(`http://127.0.0.1:${match[1]}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(4000),
      });
      return { dir, get };
    }
  }
  assert.fail("server exited before listening");
}

async function check(get, ok, version = SHA) {
  const res = await get("/api/health");
  assert.equal(res.status, ok ? 200 : 503);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { ok, version });
}

test("readiness follows storage loss and recovery while liveness retains seed counts", async (t) => {
  const { dir, get } = await start(t, SHA);
  await check(get, true);
  assert.equal((await get("/api/health/detail")).status, 404);
  assert.equal((await get("/api/health", "POST")).status, 405);

  const orders = join(dir, "orders");
  const saved = join(dir, "saved");
  await rename(orders, saved);
  await check(get, false);
  const live = await get("/healthz");
  assert.equal(live.status, 200);
  const body = await live.json();
  assert.equal(body.ok, true);
  assert.ok(body.orders > 0 && body.items > 0);
  assert.equal(body.stateRev, 0);

  await mkdir(orders);
  await writeFile(join(orders, "only.history.json"), "[]");
  await mkdir(join(orders, "bogus.json"));
  await check(get, false);
  await rename(orders, join(dir, "empty"));
  await rename(saved, orders);
  await check(get, true);
});

test("a local build without a revision uses Kit's dev fallback", async (t) => {
  const { get } = await start(t, "");
  await check(get, true, "dev");
  const created = await get("/api/orders", "POST");
  assert.equal(created.status, 201);
  assert.equal((await get("/api/orders/road-to-secret-wars", "DELETE")).status, 200);
  assert.equal((await (await get("/healthz")).json()).items, 0);
  await check(get, true, "dev");
});

test("a malformed revision is never echoed or reported healthy", async (t) => {
  const { get } = await start(t, SHA.slice(0, 8));
  await check(get, false, "dev");
});
