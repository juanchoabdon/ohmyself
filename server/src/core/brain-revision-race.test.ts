// Run with `pnpm --filter @ohmyself/server test`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Brain } from "./brain.js";
import { ConflictError } from "./errors.js";
import { FsIndex } from "./indexer/fs.js";
import { FsVault } from "./vault/fs.js";
import { FsVersionStore } from "./versions/fs.js";

const ALL = ["public", "private", "secret"] as const;
let dir: string;
let brain: Brain;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "oms-race-"));
  const vault = new FsVault(join(dir, "vault"));
  brain = new Brain(vault, new FsIndex(vault), new FsVersionStore(join(dir, "versions")));
  await brain.importRaw(
    "space",
    "operations/daily/d.md",
    "---\nid: d\ntitle: d\ntype: operations\nvisibility: private\n---\n## Action items\n\n### JD\n\n- **[A] uno**\n",
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// bonds daily 2026-12-02: two writers with the same base_revision both passed
// the check; the later vault write erased the other's new bullet.
test("two writes with the same base_revision: one wins, the other conflicts", async () => {
  const base = (await brain.getRevision("space", "operations/daily/d.md", [...ALL]))!;
  const add = brain.updateNote(
    "space",
    "operations/daily/d.md",
    { body: "## Action items\n\n### JD\n\n- **[A] uno**\n- **[B] nuevo**\n", base_revision: base },
    [...ALL],
  );
  const edit = brain.updateNote(
    "space",
    "operations/daily/d.md",
    { body: "## Action items\n\n### JD\n\n- **[A] uno editado**\n", base_revision: base },
    [...ALL],
  );
  const results = await Promise.allSettled([add, edit]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof ConflictError);
  // The revision handed back is the body that is actually stored.
  const winner = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ body: string; revision?: string }>).value;
  const now = await brain.readNote("space", "operations/daily/d.md", [...ALL]);
  assert.equal(now.body, winner.body);
  assert.equal(await brain.getRevision("space", "operations/daily/d.md", [...ALL]), winner.revision);
});

test("concurrent appends keep every line", async () => {
  await Promise.all(
    ["- **[B] dos**", "- **[C] tres**", "- **[D] cuatro**"].map((line) =>
      brain.appendToNote("space", "operations/daily/d.md", line, [...ALL]),
    ),
  );
  const now = await brain.readNote("space", "operations/daily/d.md", [...ALL]);
  for (const id of ["[A]", "[B]", "[C]", "[D]"]) assert.ok(now.body.includes(id), id);
});
