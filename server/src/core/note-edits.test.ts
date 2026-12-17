// edit_space_note: change one line of a wiki page without resending the page.
// bonds 2026-12-17: ticking one box in operations/semana-en-curso.md (~62 KB)
// meant sending the whole page back, and «vía» came back as «v��a» in row #91.
// Run with `pnpm --filter @ohmyself/server test`.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { gateWrite } from "../mcp/draft-gate.js";
import { Brain } from "./brain.js";
import { BadRequestError, ConflictError } from "./errors.js";
import { FsIndex } from "./indexer/fs.js";
import { applyTextEdits } from "./note-edits.js";
import { FsVault } from "./vault/fs.js";
import { FsVersionStore } from "./versions/fs.js";

const ALL = ["public", "private", "secret"] as const;
const PATH = "operations/semana-en-curso.md";
const BODY = [
  "## Milestones",
  "",
  "| # | Qué | Cómo |",
  "|---|---|---|",
  "| 91 | Pace lee la semana | vía el wiki — «sin Flowya» ✎ |",
  "",
  "### JD",
  "",
  "- [ ] JD25.3 Pulse en main — ñandú, acción, «vía» ✎",
  "- [ ] JD25.4 Spec de bondi — revisión",
  "",
].join("\n");

let dir: string;
let vault: FsVault;
let brain: Brain;

const read = () => brain.readNote("space", PATH, [...ALL]);
const rev = async () => (await brain.getRevision("space", PATH, [...ALL]))!;
const rawOnDisk = () => readFileSync(join(dir, "vault", "space", PATH));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "oms-edit-"));
  vault = new FsVault(join(dir, "vault"));
  brain = new Brain(vault, new FsIndex(vault), new FsVersionStore(join(dir, "versions")));
  await brain.importRaw(
    "space",
    PATH,
    `---\nid: semana\ntitle: Semana en curso\ntype: operations\nvisibility: private\n---\n${BODY}`,
  );
  // A first revision, so base_revision has something to compare against.
  await brain.updateNote("space", PATH, { body: BODY }, [...ALL]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("one exact replacement changes only that text and writes a new revision", async () => {
  const before = await rev();
  const note = await brain.editNote(
    "space",
    PATH,
    [{ old_text: "- [ ] JD25.3", new_text: "- [x] JD25.3" }],
    [...ALL],
    undefined,
    before,
  );
  assert.equal(note.body, BODY.replace("- [ ] JD25.3", "- [x] JD25.3"));
  assert.equal((await read()).body, note.body);
  assert.notEqual(note.revision, before);
  assert.equal(await rev(), note.revision);
});

test("old_text that isn't there writes nothing", async () => {
  const before = await rev();
  await assert.rejects(
    brain.editNote("space", PATH, [{ old_text: "- [ ] JD99.9", new_text: "- [x] JD99.9" }], [...ALL]),
    (err: unknown) => err instanceof BadRequestError && /edit 1: old_text not found/.test(err.message),
  );
  assert.equal((await read()).body, BODY);
  assert.equal(await rev(), before);
});

test("old_text that occurs twice writes nothing", async () => {
  const before = await rev();
  await assert.rejects(
    brain.editNote("space", PATH, [{ old_text: "- [ ] JD25", new_text: "- [x] JD25" }], [...ALL]),
    (err: unknown) => err instanceof BadRequestError && /more than once/.test(err.message),
  );
  assert.equal((await read()).body, BODY);
  assert.equal(await rev(), before);
});

test("a later edit that fails rolls back the earlier ones: nothing is written", async () => {
  const before = await rev();
  await assert.rejects(
    brain.editNote(
      "space",
      PATH,
      [
        { old_text: "- [ ] JD25.3", new_text: "- [x] JD25.3" },
        { old_text: "no existe", new_text: "x" },
      ],
      [...ALL],
    ),
    (err: unknown) => err instanceof BadRequestError && /edit 2:/.test(err.message),
  );
  assert.equal((await read()).body, BODY);
  assert.equal(await rev(), before);
});

test("a stale base_revision conflicts with the latest markdown and writes nothing", async () => {
  const stale = await rev();
  await brain.editNote("space", PATH, [{ old_text: "JD25.4 Spec", new_text: "JD25.4 Spec v2" }], [...ALL]);
  const live = await rev();
  await assert.rejects(
    brain.editNote(
      "space",
      PATH,
      [{ old_text: "- [ ] JD25.3", new_text: "- [x] JD25.3" }],
      [...ALL],
      undefined,
      stale,
    ),
    (err: unknown) =>
      err instanceof ConflictError &&
      err.detail?.currentRevision === live &&
      (err.detail?.markdown ?? "").includes("JD25.4 Spec v2"),
  );
  assert.ok((await read()).body.includes("- [ ] JD25.3"));
  assert.equal(await rev(), live);
});

test("several edits apply in order, each against the result of the one before", async () => {
  const note = await brain.editNote(
    "space",
    PATH,
    [
      { old_text: "- [ ] JD25.3", new_text: "- [x] JD25.3" },
      // Only unique once the first edit has run.
      { old_text: "- [ ] JD25", new_text: "- [x] JD25" },
      { old_text: "- [x] JD25.4 Spec de bondi — revisión", new_text: "- [x] JD25.4 Spec de bondi — aprobada" },
      { old_text: "| 91 |", new_text: "| 92 |" },
    ],
    [...ALL],
  );
  assert.ok(note.body.includes("- [x] JD25.3 Pulse en main"));
  assert.ok(note.body.includes("- [x] JD25.4 Spec de bondi — aprobada"));
  assert.ok(note.body.includes("| 92 | Pace lee la semana"));
  assert.ok(!note.body.includes("- [ ]"));
});

test("UTF-8 comes out intact: accents, «», ✎ and — survive byte for byte", async () => {
  const before = rawOnDisk().toString("utf8");
  await brain.editNote(
    "space",
    PATH,
    [{ old_text: "«vía» ✎", new_text: "«vía» ✎ — hecho, ñandú" }],
    [...ALL],
  );
  const after = rawOnDisk();
  const text = after.toString("utf8");
  assert.ok(!text.includes("�"), "no replacement characters");
  assert.equal(Buffer.from(text, "utf8").compare(after), 0, "valid UTF-8 round trip");
  // Everything outside the edit is untouched, including the other «vía» row.
  assert.ok(text.includes("| 91 | Pace lee la semana | vía el wiki — «sin Flowya» ✎ |"));
  assert.ok(text.includes("- [ ] JD25.3 Pulse en main — ñandú, acción, «vía» ✎ — hecho, ñandú"));
  assert.equal(
    text.replace("«vía» ✎ — hecho, ñandú", "«vía» ✎").replace(/^updated: .*$/m, ""),
    before.replace(/^updated: .*$/m, ""),
  );
});

test("$-patterns in new_text land literally", () => {
  assert.equal(applyTextEdits("costo: X", [{ old_text: "X", new_text: "$& $1 $$" }]), "costo: $& $1 $$");
});

test("edits that leave the body as it was write nothing", async () => {
  const before = await rev();
  const note = await brain.editNote("space", PATH, [{ old_text: "JD25.4", new_text: "JD25.4" }], [...ALL]);
  assert.equal(note.unchanged, true);
  assert.equal(note.revision, before);
  assert.equal(await rev(), before);
});

test("empty edits and empty old_text are refused", () => {
  assert.throws(() => applyTextEdits(BODY, []), BadRequestError);
  assert.throws(() => applyTextEdits(BODY, [{ old_text: "", new_text: "x" }]), BadRequestError);
});

test("an edit to a spec that isn't approved is gated like update_space_note", async () => {
  const spec = { meta: { type: "spec", title: "bondi cuenta lo nuevo", tags: ["draft"] }, body: "Status: draft\n\n## Por qué\n" };
  const edited = applyTextEdits(spec.body, [{ old_text: "## Por qué", new_text: "## Por qué\n\nPorque sí." }]);
  const req = { spaceId: "space-1", space: "bonds", path: "product/specs/nuevo.md", body: edited };
  const read = async () => spec;
  const preview = await gateWrite(req, read);
  assert.equal(preview?.status, "draft_pending_confirmation");
  assert.equal(await gateWrite({ ...req, confirmToken: preview?.confirm_token }, read), null);
  // An approved spec edits directly.
  const approved = { ...spec, meta: { ...spec.meta, tags: ["approved"] } };
  assert.equal(await gateWrite(req, async () => approved), null);
});
