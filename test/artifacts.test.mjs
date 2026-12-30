import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm, symlink, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeProjectionCache } from "../lib/artifacts.js";

/** 造一个临时 sessions 根，测试结束务必清理。 */
async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), "dscc-artifacts-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("投影缓存：精确文件名删除，且同样不碰另一种拼写（无守卫）", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "s1.json"), "{}");
    await writeFile(join(root, "session-s1.json"), "{}");

    const r = await removeProjectionCache("s1", { root, matchAlternateIdSpelling: true });
    assert.equal(r.count, 1);
    assert.deepEqual(await readdir(root), ["session-s1.json"]);

    const r2 = await removeProjectionCache("s1", {
      root,
      matchAlternateIdSpelling: true,
      isKnownSession: () => false,
    });
    assert.equal(r2.count, 1);
    assert.deepEqual(await readdir(root), []);
  });
});

test("投影缓存：非法 id 抛错", async () => {
  await assert.rejects(() => removeProjectionCache("a/b"), /invalid sessionId/);
});

test("投影缓存：无 isKnownSession 守卫时只删精确 id，对偶拼写绝不触碰", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "s1.json"), "{}");
    await writeFile(join(root, "session-s1.json"), "{}");
    const r = await removeProjectionCache("s1", { root, matchAlternateIdSpelling: true });
    assert.equal(r.count, 1);
    assert.deepEqual(await readdir(root), ["session-s1.json"]);
    assert.ok(r.skipped.some((p) => p.endsWith("session-s1.json")));
  });
});

test("投影缓存：isKnownSession 判定为另一个真实会话时跳过对偶拼写", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "session-abc.json"), "{}");
    const r = await removeProjectionCache("abc", { root, matchAlternateIdSpelling: true, isKnownSession: () => true });
    assert.equal(r.count, 0);
    assert.equal(r.skipped.length, 1);
    assert.deepEqual(await readdir(root), ["session-abc.json"]);
  });
});
