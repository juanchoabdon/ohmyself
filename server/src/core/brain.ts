import { chunkNote, embedTextForChunk } from "./chunker.js";
import { retargetComments } from "./comments.js";
import {
  defaultVisibilityForType,
  folderForType,
  undeclaredPillar,
  undeclaredType,
  type UserConfig,
} from "./config.js";
import { embedQuery, embedTexts, embeddingsEnabled } from "./embeddings.js";
import { emitBrainEvent } from "./events.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { excerptOf, parseNote, serializeNote, todayISO } from "./frontmatter.js";
import { applyTextEdits, type TextEdit } from "./note-edits.js";
import { passageBudget, passageOf } from "./passages.js";
import { stripRedundantTitleH1 } from "./titleBody.js";
import type { BrainIndex } from "./indexer/types.js";
import type {
  ChunkRecord,
  HybridHit,
  IndexRecord,
  IndexedNote,
  ListOptions,
  Note,
  NoteMeta,
  SearchOptions,
  TimelineOptions,
  Visibility,
} from "./types.js";
import type { Vault } from "./vault/types.js";
import type { WriteAttribution } from "./versions/types.js";
import type { VersionOp, VersionStore } from "./versions/types.js";

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "untitled";
}

export interface CreateNoteInput {
  type: string;
  title: string;
  body?: string;
  visibility?: Visibility;
  tags?: string[];
  links?: string[];
  /** Extra frontmatter keys (e.g. source_url, owner, status). Preserved round-trip. */
  extra?: Record<string, unknown>;
  /** Explicit relative path; if omitted it is derived from type + title. */
  path?: string;
}

export interface UpdateNoteInput {
  body?: string;
  title?: string;
  visibility?: Visibility;
  tags?: string[];
  links?: string[];
  /** Extra frontmatter keys; shallow-merged into existing extra on update. */
  extra?: Record<string, unknown>;
  /** Optimistic-lock token from read_note / read_space_note (`revision`). */
  base_revision?: string;
}

export interface UpsertNoteInput {
  type: string;
  title?: string;
  body?: string;
  /** Append `body` to the existing note instead of replacing it. */
  append?: boolean;
  visibility?: Visibility;
  tags?: string[];
  links?: string[];
  /** Extra frontmatter keys; shallow-merged into existing extra on update. */
  extra?: Record<string, unknown>;
}

const declaredFolders = (config: UserConfig): string =>
  [...new Set(config.noteTypes.map((t) => t.folder))].join(", ");

/** Ties a content Vault + a derived BrainIndex together and enforces
 *  per-note visibility for a given set of allowed levels. */
/** Puro: quién cargó la nota, del frontmatter. Se acepta `author` o `by`,
 *  string y no vacío; cualquier otra cosa es como no tenerlo. */
export function authorOf(meta: NoteMeta): string | undefined {
  const raw = (meta.extra?.author ?? meta.extra?.by) as unknown;
  if (typeof raw !== "string") return undefined;
  const name = raw.trim();
  return name.length > 0 && name.length <= 80 ? name : undefined;
}

/**
 * One write at a time per note, inside this process. The revision check
 * (`assertRevision`) and the vault write used to be separate awaits, so two
 * writers holding the same `base_revision` both passed the check and the later
 * vault write silently replaced the earlier one — while the version rows could
 * land in the other order, so the revision handed back by a write could show
 * the other writer's body (bonds daily 2026-12-02: a dozen agents rewrote the
 * page all day; bullets added by one vanished under another's edit with no
 * conflict). Serialising check → write → version per note makes
 * `base_revision` a real compare-and-swap. Single Railway instance: an
 * in-process lock is enough.
 */
const noteLocks = new Map<string, Promise<void>>();

export async function withNoteLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prev = noteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const tail = prev.then(() => mine);
  noteLocks.set(key, tail);
  await prev;
  try {
    return await run();
  } finally {
    release();
    if (noteLocks.get(key) === tail) noteLocks.delete(key);
  }
}

const noteLockKey = (spaceId: string, path: string) => `${spaceId}\u0000${path.trim().replace(/^\/+/, "")}`;

export class Brain {
  constructor(
    private vault: Vault,
    private index: BrainIndex,
    private versions: VersionStore,
  ) {}

  private indexRecord(path: string, meta: NoteMeta, body: string, person?: string): IndexRecord {
    return {
      path,
      id: meta.id,
      title: meta.title,
      type: meta.type,
      visibility: meta.visibility,
      tags: meta.tags,
      links: meta.links,
      created: meta.created,
      updated: meta.updated,
      // Quién cargó la nota. El frontmatter manda cuando lo trae — es el
      // carril de quien escribe POR alguien (bonds guardando lo que pidió un
      // miembro del room) — y si no, es la persona autenticada, que llega
      // igual desde MCP, desde la web o desde la API.
      author: authorOf(meta) ?? person,
      excerpt: excerptOf(body),
      content: body,
    };
  }

  /** Persist a note to the derived index: the note_index row (always) and its
   *  chunk embeddings (when the backend supports them). Chunk sync is best-effort
   *  — it never blocks or fails a write, since chunks are rebuildable via backfill. */
  /** `person` SOLO en la creación: el autor es quien creó la nota y una
   *  reescritura no lo cambia. En un update el autor sale del frontmatter si
   *  lo trae, y si no, la columna no viaja y conserva lo que ya tenía. */
  private async writeIndex(spaceId: string, path: string, meta: NoteMeta, body: string, person?: string) {
    const rec = this.indexRecord(path, meta, body, person);
    await this.index.upsert(spaceId, rec);
    await this.syncChunks(spaceId, rec, body);
  }

  private async syncChunks(spaceId: string, rec: IndexRecord, body: string) {
    if (!this.index.upsertChunks) return;
    try {
      const chunks = chunkNote(body);
      let embeddings: (number[] | null)[] = chunks.map(() => null);
      if (chunks.length && embeddingsEnabled()) {
        embeddings = await embedTexts(chunks.map((c) => embedTextForChunk(rec.title, c)));
      }
      const records: ChunkRecord[] = chunks.map((c, i) => ({
        section: c.section,
        pos: c.pos,
        content: c.content,
        embedding: embeddings[i] ?? null,
      }));
      await this.index.upsertChunks(spaceId, rec, records);
    } catch {
      /* derived + rebuildable: a failed embed must never break the write */
    }
  }

  private async removeChunks(spaceId: string, path: string) {
    if (!this.index.removeChunks) return;
    try {
      await this.index.removeChunks(spaceId, path);
    } catch {
      /* best-effort */
    }
  }

  private async recordVersion(
    spaceId: string,
    notePath: string,
    meta: NoteMeta,
    raw: string | null,
    op: VersionOp,
    attr?: WriteAttribution,
  ): Promise<string | null> {
    try {
      return await this.versions.record(spaceId, {
        path: notePath,
        title: meta.title,
        visibility: meta.visibility,
        author: attr?.author ?? "ohmyself",
        summary: attr?.summary,
        op,
        raw,
      });
    } catch {
      /* version history is best-effort; vault/index remain SSOT */
      return null;
    }
  }

  async getRevision(userId: string, path: string, allowed: Visibility[]): Promise<string | null> {
    await this.readNote(userId, path, allowed);
    return this.versions.latestRevision(userId, path, allowed);
  }

  /** Throws ConflictError (with the latest markdown) when `baseRevision` is
   *  stale. Advisory outside a write: the write re-checks under the lock. */
  async checkRevision(userId: string, path: string, allowed: Visibility[], baseRevision?: string): Promise<void> {
    await this.assertRevision(userId, path, allowed, baseRevision);
  }

  private async assertRevision(
    userId: string,
    path: string,
    allowed: Visibility[],
    baseRevision?: string,
  ): Promise<void> {
    if (baseRevision === undefined) return;
    const current = await this.versions.latestRevision(userId, path, allowed);
    if (baseRevision === current) return;
    if (!baseRevision && !current) return;
    let markdown: string | undefined;
    try {
      markdown = (await this.readNote(userId, path, allowed)).body;
    } catch {
      /* best-effort — conflict payload still has revision ids */
    }
    throw new ConflictError(
      current
        ? `stale revision: expected ${baseRevision ?? "none"}, current is ${current}`
        : "stale revision: note has no prior version",
      {
        path,
        expectedRevision: baseRevision,
        currentRevision: current,
        markdown,
      },
    );
  }

  async createNote(
    userId: string,
    input: CreateNoteInput,
    config: UserConfig,
    allowed?: Visibility[],
    attr?: WriteAttribution,
  ): Promise<Note> {
    if (!input.title?.trim()) throw new BadRequestError("title is required");
    const type = input.type?.trim() || "note";
    const visibility = input.visibility ?? defaultVisibilityForType(config, type);
    // Enforce scope even when visibility is implied by the note type (e.g. a
    // `private`-scoped connection creating a `finance` note that defaults to
    // `secret`). Without this, the type's default could exceed the caller's scope.
    if (allowed && !allowed.includes(visibility)) {
      throw new ForbiddenError(`your scope can't write ${visibility} notes`);
    }
    const { requireNoteRoom } = await import("./billing.js");
    await requireNoteRoom(userId);
    const path =
      input.path?.trim().replace(/^\/+/, "") ??
      `${folderForType(config, type)}/${slugify(input.title)}.md`;

    const foreign = undeclaredPillar(config, path);
    if (foreign) {
      throw new BadRequestError(
        `this space has no "${foreign}/" — it belongs to a personal brain, not this taxonomy. ` +
          `Use one of: ${declaredFolders(config)}`,
      );
    }
    const foreignType = undeclaredType(config, type);
    if (foreignType) {
      throw new BadRequestError(
        `"${foreignType}" is not a type in this space. Use one of: ` +
          `${config.noteTypes.map((t) => t.id).join(", ")}`,
      );
    }

    const existing = await this.vault.read(userId, path);
    if (existing) throw new BadRequestError(`note already exists at ${path}`);

    const meta: NoteMeta = {
      id: slugify(input.title),
      title: input.title.trim(),
      type,
      visibility,
      tags: input.tags ?? [],
      links: input.links ?? [],
      created: todayISO(),
      updated: todayISO(),
      extra: input.extra && Object.keys(input.extra).length ? input.extra : undefined,
    };
    // El autor se graba en la NOTA, no solo en el índice: así sobrevive a un
    // move, a un reindex y a un backfill, y el índice queda siendo lo que
    // debe ser, algo derivado. Es quien la CREÓ y no cambia; cuándo se tocó
    // por última vez ya lo dice `written`.
    if (!authorOf(meta) && attr?.person) {
      meta.extra = { ...(meta.extra ?? {}), author: attr.person };
    }
    const body = stripRedundantTitleH1(input.body ?? "", meta.title);
    const raw = serializeNote(meta, body);
    await this.vault.write(userId, path, raw);
    await this.writeIndex(userId, path, meta, body, attr?.person);
    await this.recordVersion(userId, path, meta, raw, "create", attr);
    emitBrainEvent({
      type: "note_created",
      spaceId: userId,
      path,
      updated: meta.updated,
      summary: attr?.summary,
    });
    return { path, meta, body };
  }

  /**
   * Create the note at `path`, or update it if it already exists. The backbone
   * of the high-level "maintain my second self" tools (update identity, upsert
   * project, save memory, …). Tags/links are merged (union) on update; `body`
   * can replace or append. Visibility is enforced against `allowed`.
   */
  async upsertNote(
    userId: string,
    path: string,
    input: UpsertNoteInput,
    config: UserConfig,
    allowed: Visibility[],
    attr?: WriteAttribution,
  ): Promise<{ note: Note; created: boolean }> {
    const clean = path.trim().replace(/^\/+/, "");
    const existingRaw = await this.vault.read(userId, clean);

    if (existingRaw != null) {
      const { meta, body: curBody } = parseNote(existingRaw, clean);
      if (!allowed.includes(meta.visibility)) throw new NotFoundError(`no note at ${clean}`);
      const patch: UpdateNoteInput = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.visibility !== undefined) patch.visibility = input.visibility;
      if (input.tags?.length) patch.tags = Array.from(new Set([...meta.tags, ...input.tags]));
      if (input.links?.length) patch.links = Array.from(new Set([...meta.links, ...input.links]));
      if (input.extra && Object.keys(input.extra).length) patch.extra = input.extra;
      if (input.body !== undefined) {
        patch.body = input.append
          ? `${curBody.replace(/\s+$/, "")}\n\n${input.body.trim()}\n`
          : input.body;
      }
      const note = await this.updateNote(userId, clean, patch, allowed, attr);
      return { note, created: false };
    }

    const visibility = input.visibility ?? defaultVisibilityForType(config, input.type);
    if (!allowed.includes(visibility)) {
      throw new ForbiddenError(`your scope can't write ${visibility} notes`);
    }
    const note = await this.createNote(
      userId,
      {
        type: input.type,
        title: input.title ?? clean.split("/").pop()!.replace(/\.md$/, ""),
        body: input.body ?? "",
        visibility,
        tags: input.tags,
        links: input.links,
        extra: input.extra,
        path: clean,
      },
      config,
      allowed,
      attr,
    );
    return { note, created: true };
  }

  async getNoteHistory(
    spaceId: string,
    path: string,
    allowed: Visibility[],
    opts?: { limit?: number; offset?: number },
  ) {
    return this.versions.history(spaceId, path, allowed, opts);
  }

  async getRecentActivity(
    spaceId: string,
    allowed: Visibility[],
    opts?: { limit?: number },
  ) {
    return this.versions.recentActivity(spaceId, allowed, opts);
  }

  async restoreVersion(
    userId: string,
    path: string,
    version: string,
    allowed: Visibility[],
    attr?: WriteAttribution,
  ): Promise<Note> {
    const raw = await this.versions.readAtVersion(userId, path, version, allowed);
    if (raw == null) throw new NotFoundError(`no version ${version} for ${path}`);
    const { meta, body } = parseNote(raw, path);
    if (!allowed.includes(meta.visibility)) throw new NotFoundError(`no note at ${path}`);
    const prevRaw = await this.vault.read(userId, path);
    meta.updated = todayISO();
    const next = serializeNote(meta, body);
    await this.vault.write(userId, path, next);
    await this.writeIndex(userId, path, meta, body);
    await this.recordVersion(userId, path, meta, next, "restore", {
      author: attr?.author ?? "human",
      summary: attr?.summary ?? `restore ${version}`,
    });
    emitBrainEvent({
      type: "note_updated",
      spaceId: userId,
      path,
      updated: meta.updated,
      summary: attr?.summary ?? `restore ${version}`,
    });
    // A restore is a body write like any other: without this push, an open
    // editor keeps the pre-restore doc and its next autosave undoes the restore.
    {
      const { pushBodyToCollab } = await import("../collab/sync.js");
      const prev = prevRaw ? parseNote(prevRaw, path) : null;
      const prevBody = prev ? stripRedundantTitleH1(prev.body, prev.meta.title) : undefined;
      void pushBodyToCollab(userId, path, stripRedundantTitleH1(body, meta.title), prevBody);
    }
    return { path, meta, body };
  }

  /** Write a note from raw markdown at an exact path, preserving its
   *  frontmatter as-is. Used for seeding and file-based imports. */
  async importRaw(
    userId: string,
    path: string,
    raw: string,
    attr?: WriteAttribution,
  ): Promise<Note> {
    const { meta, body } = parseNote(raw, path);
    await this.vault.write(userId, path, raw);
    await this.writeIndex(userId, path, meta, body);
    await this.recordVersion(userId, path, meta, raw, "update", attr);
    emitBrainEvent({
      type: "note_updated",
      spaceId: userId,
      path,
      updated: meta.updated,
      summary: attr?.summary,
    });
    return { path, meta, body };
  }

  async readNote(userId: string, path: string, allowed: Visibility[]): Promise<Note> {
    const raw = await this.vault.read(userId, path);
    if (raw == null) throw new NotFoundError(`no note at ${path}`);
    const { meta, body } = parseNote(raw, path);
    // Don't reveal existence of notes above the caller's level.
    if (!allowed.includes(meta.visibility)) throw new NotFoundError(`no note at ${path}`);
    return { path, meta, body };
  }

  async updateNote(
    userId: string,
    path: string,
    patch: UpdateNoteInput,
    allowed: Visibility[],
    attr?: WriteAttribution,
  ): Promise<Note> {
    return withNoteLock(noteLockKey(userId, path), () => this.updateNoteLocked(userId, path, patch, allowed, attr));
  }

  /** Caller holds the note's lock. */
  private async updateNoteLocked(
    userId: string,
    path: string,
    patch: UpdateNoteInput,
    allowed: Visibility[],
    attr?: WriteAttribution,
  ): Promise<Note> {
    const { base_revision, ...notePatch } = patch;
    const current = await this.readNote(userId, path, allowed); // enforces visibility
    await this.assertRevision(userId, path, allowed, base_revision);
    const meta: NoteMeta = { ...current.meta };
    if (notePatch.title !== undefined) meta.title = notePatch.title;
    if (notePatch.tags !== undefined) meta.tags = notePatch.tags;
    if (notePatch.links !== undefined) meta.links = notePatch.links;
    if (notePatch.extra !== undefined) {
      const merged = { ...(current.meta.extra ?? {}), ...notePatch.extra };
      meta.extra = Object.keys(merged).length ? merged : undefined;
    }
    if (notePatch.visibility !== undefined) {
      if (!allowed.includes(notePatch.visibility)) {
        throw new ForbiddenError("cannot set a visibility above your scope");
      }
      meta.visibility = notePatch.visibility;
    }
    meta.updated = todayISO();
    const body =
      notePatch.body !== undefined ? stripRedundantTitleH1(notePatch.body, meta.title) : current.body;
    const raw = serializeNote(meta, body);
    await this.vault.write(userId, path, raw);
    await this.writeIndex(userId, path, meta, body);
    const revision = await this.recordVersion(userId, path, meta, raw, "update", attr);
    emitBrainEvent({
      type: "note_updated",
      spaceId: userId,
      path,
      updated: meta.updated,
      summary: attr?.summary,
    });
    // Push vault body into the live Yjs room for open editors — skip the collab
    // autosave round-trip (`summary: "live edit"`) to avoid feedback loops.
    // The previous body lets the push tell an idle open editor (live == prev,
    // safe to replace) from unsaved human edits in flight (skip).
    if (notePatch.body !== undefined && attr?.summary !== "live edit") {
      const { pushBodyToCollab } = await import("../collab/sync.js");
      const prevBody = stripRedundantTitleH1(current.body, current.meta.title);
      void pushBodyToCollab(userId, path, body, prevBody);
    }
    return { path, meta, body, revision: revision ?? undefined };
  }

  async appendToNote(
    userId: string,
    path: string,
    text: string,
    allowed: Visibility[],
    attr?: WriteAttribution,
    baseRevision?: string,
  ): Promise<Note> {
    // Read and write under one lock: reading outside it let a write that
    // landed in between be replaced by this append's older body.
    return withNoteLock(noteLockKey(userId, path), async () => {
      const current = await this.readNote(userId, path, allowed);
      const body = `${current.body.replace(/\s+$/, "")}\n\n${text.trim()}\n`;
      return this.updateNoteLocked(userId, path, { body, base_revision: baseRevision }, allowed, attr);
    });
  }

  /**
   * Replace pieces of a note's body in place (`edits` in order, each `old_text`
   * exactly once) without the caller resending the whole page. Read, check and
   * write happen under the note's lock and go through the same write as
   * updateNote (revision CAS, versions, collab push). A stale `baseRevision`
   * conflicts before any edit is tried; an edit that doesn't match writes
   * nothing. Edits that leave the body as it was write nothing either and
   * return the current revision with `unchanged: true`.
   */
  async editNote(
    userId: string,
    path: string,
    edits: readonly TextEdit[],
    allowed: Visibility[],
    attr?: WriteAttribution,
    baseRevision?: string,
  ): Promise<Note & { unchanged?: boolean }> {
    return withNoteLock(noteLockKey(userId, path), async () => {
      const current = await this.readNote(userId, path, allowed);
      await this.assertRevision(userId, path, allowed, baseRevision);
      const body = applyTextEdits(current.body, edits);
      if (body === current.body) {
        const revision = await this.versions.latestRevision(userId, path, allowed);
        return { ...current, revision: revision ?? undefined, unchanged: true };
      }
      return this.updateNoteLocked(userId, path, { body, base_revision: baseRevision }, allowed, attr);
    });
  }

  async deleteNote(
    userId: string,
    path: string,
    allowed: Visibility[],
    attr?: WriteAttribution,
  ): Promise<void> {
    const current = await this.readNote(userId, path, allowed); // enforce visibility / existence
    await this.vault.remove(userId, path);
    await this.index.remove(userId, path);
    await this.removeChunks(userId, path);
    await this.recordVersion(userId, path, current.meta, null, "delete", attr);
    const { deleteCollabState } = await import("../collab/state-store.js");
    await deleteCollabState(userId, path).catch(() => {});
    emitBrainEvent({
      type: "note_deleted",
      spaceId: userId,
      path,
      summary: attr?.summary,
    });
  }

  /** Move/rename a note to a new path, preserving its frontmatter. Used by the
   *  UI to rename notes and folders (one move per file under the folder). */
  async moveNote(
    userId: string,
    from: string,
    to: string,
    allowed: Visibility[],
    attr?: WriteAttribution,
    config?: UserConfig,
  ): Promise<Note> {
    const dest = to.trim().replace(/^\/+/, "");
    if (!dest) throw new BadRequestError("destination path is required");
    if (!dest.endsWith(".md")) throw new BadRequestError("destination must end in .md");
    const foreign = config ? undeclaredPillar(config, dest) : null;
    if (foreign) {
      throw new BadRequestError(
        `this space has no "${foreign}/" folder. Use one of: ${declaredFolders(config!)}`,
      );
    }
    const current = await this.readNote(userId, from, allowed); // existence + visibility
    if (dest === from) return current;
    const collision = await this.vault.read(userId, dest);
    if (collision != null) throw new BadRequestError(`a note already exists at ${dest}`);

    const raw = serializeNote(current.meta, current.body);
    await this.vault.write(userId, dest, raw);
    await this.writeIndex(userId, dest, current.meta, current.body);
    await this.vault.remove(userId, from);
    await this.index.remove(userId, from);
    await this.removeChunks(userId, from);
    await this.recordVersion(userId, dest, current.meta, raw, "move", {
      author: attr?.author ?? "ohmyself",
      summary: attr?.summary ?? `move ${from} → ${dest}`,
    });
    // Comment threads key off (space, path), so they have to follow the rename.
    await retargetComments(userId, from, dest);
    const { migrateCollabState } = await import("../collab/state-store.js");
    await migrateCollabState(userId, from, dest).catch(() => {});
    emitBrainEvent({
      type: "note_moved",
      spaceId: userId,
      path: from,
      to: dest,
      updated: current.meta.updated,
      summary: attr?.summary ?? `move ${from} → ${dest}`,
    });
    return { path: dest, meta: current.meta, body: current.body };
  }

  async listNotes(userId: string, opts: ListOptions): Promise<IndexedNote[]> {
    return this.index.list(userId, opts);
  }

  async folderCounts(userId: string, allowed: Visibility[]) {
    return this.index.folderCounts(userId, allowed);
  }

  async search(userId: string, query: string, opts: SearchOptions): Promise<IndexedNote[]> {
    const hits = await this.hybridSearch(userId, query, opts);
    if (hits) return hits;
    return this.index.search(userId, query, opts);
  }

  /** Lexical-only search (bypasses hybrid). Exposed for A/B evaluation of the
   *  retrieval layers; normal callers should use `search`. */
  async lexicalSearch(userId: string, query: string, opts: SearchOptions): Promise<IndexedNote[]> {
    return this.index.search(userId, query, opts);
  }

  /** Hybrid (semantic + lexical) search when the backend supports it, else null
   *  so callers fall back to lexical. Returns null on empty query, missing
   *  capability, error, or zero hits — anything that should defer to `search`. */
  private async hybridSearch(
    userId: string,
    query: string,
    opts: SearchOptions,
  ): Promise<HybridHit[] | null> {
    if (!this.index.hybridSearch || !query.trim()) return null;
    try {
      const embedding = embeddingsEnabled() ? await embedQuery(query) : null;
      const hits = await this.index.hybridSearch(userId, query, embedding, opts);
      return hits.length ? hits : null;
    } catch {
      return null;
    }
  }

  // ── Graph / navigation primitives ──────────────────────────────────────────

  /** Notes that link TO `path` (incoming links). Empty if unsupported. */
  async getBacklinks(
    userId: string,
    path: string,
    allowed: Visibility[],
    limit = 50,
  ): Promise<IndexedNote[]> {
    if (!this.index.backlinks) return [];
    return this.index.backlinks(userId, path, allowed, limit);
  }

  /** Neighbours of a note across three relations: explicit outgoing links,
   *  incoming backlinks, and semantic near-duplicates (by chunk embedding).
   *  Each list respects visibility and excludes the note itself. */
  async getNeighbors(
    userId: string,
    path: string,
    allowed: Visibility[],
    opts?: { semanticLimit?: number },
  ): Promise<{
    note: { path: string; title: string; type: string };
    outgoing: IndexedNote[];
    backlinks: IndexedNote[];
    semantic: HybridHit[];
  }> {
    const note = await this.readNote(userId, path, allowed); // existence + visibility

    const outgoing: IndexedNote[] = [];
    for (const link of note.meta.links) {
      const n = await this.index.get(userId, link);
      if (n && allowed.includes(n.visibility)) outgoing.push(n);
    }

    const backlinks = await this.getBacklinks(userId, path, allowed);

    let semantic: HybridHit[] = [];
    if (this.index.vectorSearch && embeddingsEnabled()) {
      try {
        const seed = `${note.meta.title}. ${excerptOf(note.body)}`.trim();
        const vec = await embedQuery(seed);
        if (vec) {
          const hits = await this.index.vectorSearch(userId, vec, {
            allowed,
            limit: (opts?.semanticLimit ?? 6) + 1,
          });
          semantic = hits.filter((h) => h.path !== path).slice(0, opts?.semanticLimit ?? 6);
        }
      } catch {
        /* semantic neighbours are best-effort */
      }
    }

    return {
      note: { path: note.path, title: note.meta.title, type: note.meta.type },
      outgoing,
      backlinks,
      semantic,
    };
  }

  /** Chronological listing of notes within an optional date window. Falls back
   *  to a date-sorted `list` when the backend has no dedicated timeline. */
  async timeline(userId: string, opts: TimelineOptions): Promise<IndexedNote[]> {
    if (this.index.timeline) return this.index.timeline(userId, opts);
    const rows = await this.index.list(userId, {
      allowed: opts.allowed,
      types: opts.types,
      tags: opts.tags,
      prefix: opts.prefix,
      limit: opts.limit ?? 50,
    });
    const by = opts.by ?? "created";
    const asc = opts.order === "asc";
    return rows
      .filter((r) => {
        const d = (by === "created" ? r.created : r.updated) ?? "";
        if (opts.from && d < opts.from) return false;
        if (opts.to && d > opts.to) return false;
        return true;
      })
      .sort((a, b) => {
        const da = (by === "created" ? a.created : a.updated) ?? "";
        const db = (by === "created" ? b.created : b.updated) ?? "";
        return asc ? da.localeCompare(db) : db.localeCompare(da);
      });
  }

  /** Everything the brain knows about a named entity (person/project/concept):
   *  its canonical page (if any) plus the notes that mention or link to it. */
  async searchByEntity(
    userId: string,
    name: string,
    allowed: Visibility[],
    opts?: { limit?: number },
  ): Promise<{
    entity: { path: string; title: string; type: string } | null;
    mentions: IndexedNote[];
  }> {
    const slug = slugify(name);
    const candidates = [
      `people/${slug}.md`,
      `projects/${slug}/_index.md`,
      `concepts/${slug}.md`,
      `glossary/${slug}.md`,
    ];
    let entity: { path: string; title: string; type: string } | null = null;
    for (const p of candidates) {
      const n = await this.index.get(userId, p);
      if (n && allowed.includes(n.visibility)) {
        entity = { path: n.path, title: n.title, type: n.type };
        break;
      }
    }

    const limit = opts?.limit ?? 20;
    const byName = await this.search(userId, name, { allowed, limit });
    const links = entity ? await this.getBacklinks(userId, entity.path, allowed, limit) : [];

    const seen = new Set<string>(entity ? [entity.path] : []);
    const mentions: IndexedNote[] = [];
    for (const n of [...links, ...byName]) {
      if (seen.has(n.path)) continue;
      seen.add(n.path);
      mentions.push(n);
      if (mentions.length >= limit) break;
    }
    return { entity, mentions };
  }

  /** Safety-net reconcile: (re)embed up to `cap` notes that still have no
   *  embedded chunk. Idempotent; used by the scheduler so a best-effort embed
   *  that failed at write time self-heals within minutes. Returns how many
   *  notes were processed. */
  async embedMissing(userId: string, cap = 50): Promise<number> {
    if (!this.index.notesMissingChunks || !this.index.upsertChunks) return 0;
    const missing = await this.index.notesMissingChunks(userId, cap);
    let processed = 0;
    for (const rec of missing) {
      await this.syncChunks(userId, rec, rec.content);
      processed++;
    }
    return processed;
  }

  async linkNotes(userId: string, a: string, b: string, allowed: Visibility[]): Promise<void> {
    const na = await this.readNote(userId, a, allowed);
    const nb = await this.readNote(userId, b, allowed);
    if (!na.meta.links.includes(b)) {
      await this.updateNote(userId, a, { links: [...na.meta.links, b] }, allowed);
    }
    if (!nb.meta.links.includes(a)) {
      await this.updateNote(userId, b, { links: [...nb.meta.links, a] }, allowed);
    }
  }

  /** Aggregate the most relevant notes for a topic into structured evidence an
   *  agent can reason over. Backward-compatible: still returns `notes` + `text`
   *  (the concatenated context blob), and adds `sources` (per-hit provenance +
   *  match reasons), `coverage` (retrieval confidence), and `suggested_followups`.
   *  Respects visibility. */
  async getContext(
    userId: string,
    topic: string,
    allowed: Visibility[],
    limit = 6,
    /** `whole: true` brings the notes entire, like this did before passages
     *  (2026-09-22). Callers that only need to ANSWER should leave it off. */
    opts: { whole?: boolean } = {},
  ): Promise<{
    topic: string;
    notes: {
      path: string;
      title: string;
      body: string;
      created?: string;
      updated?: string;
      /** The body is the passage that matched, not the whole note. */
      partial?: boolean;
      /** Size of the whole note, so a caller knows what read_note would bring. */
      chars?: number;
    }[];
    text: string;
    sources: {
      path: string;
      title: string;
      type: string;
      visibility: Visibility;
      section?: string;
      score?: number;
      similarity?: number;
      match_reasons?: string[];
      excerpt?: string;
    }[];
    coverage: "high" | "medium" | "low";
    suggested_followups: string[];
    graph_hints: { from: string; path: string; title: string; relation: "outgoing" | "backlink" }[];
  }> {
    const hits = (await this.search(userId, topic, { allowed, limit })) as (IndexedNote &
      Partial<HybridHit>)[];

    // The passage, not the whole note. Six real specs came back as 138,763
    // characters (~35k tokens) in one call, with the answer buried inside; and
    // a caller that trims the blob keeps the first note and a half and drops
    // the rest in silence. Retrieval already knows where it matched, so each
    // note comes back around that, and the whole document stays one read_note
    // away. `whole: true` restores the old behaviour.
    const budget = passageBudget(hits.length);
    const notes: {
      path: string;
      title: string;
      body: string;
      created?: string;
      updated?: string;
      partial?: boolean;
      chars?: number;
    }[] = [];
    for (const h of hits) {
      try {
        const n = await this.readNote(userId, h.path, allowed);
        const body = opts.whole ? n.body : passageOf(n.body, h.excerpt, budget);
        notes.push({
          path: n.path,
          title: n.meta.title,
          body,
          created: n.meta.created,
          updated: n.meta.updated,
          ...(body.length < n.body.length ? { partial: true, chars: n.body.length } : {}),
        });
      } catch {
        /* skip */
      }
    }

    const sources = hits.map((h) => ({
      path: h.path,
      title: h.title,
      type: h.type,
      visibility: h.visibility,
      section: h.section,
      score: h.score,
      similarity: h.similarity,
      match_reasons: h.matchReasons,
      excerpt: h.excerpt,
    }));

    // Coverage = honest confidence that we actually retrieved the answer, not
    // just "some topically-similar notes came back". Calibrated on the real-note
    // eval: a flat spread of medium-similar notes (common on ambiguous/semantic-
    // mismatch queries) is NOT high confidence. "high" requires either a strong
    // absolute match or a clear winner (margin over the runner-up).
    const sims = hits.map((h) => h.similarity ?? 0).sort((a, b) => b - a);
    const top1 = sims[0] ?? 0;
    const margin = top1 - (sims[1] ?? 0);
    let coverage: "high" | "medium" | "low";
    if (hits.length === 0) coverage = "low";
    else if (top1 >= 0.6 || (top1 >= 0.5 && margin >= 0.08)) coverage = "high";
    else if (top1 >= 0.4 || hits.length >= 3) coverage = "medium";
    else coverage = "low";

    // Each block says where it came from: the note, and the heading the hit
    // lives under — an excerpt without an address is half a sentence.
    const sectionOf = new Map(hits.map((h) => [h.path, h.section]));
    const text = notes
      .map((n) => {
        const where = sectionOf.get(n.path);
        return `## ${n.title}\n(${n.path}${where ? ` — ${where}` : ""})\n\n${n.body}`;
      })
      .join("\n\n---\n\n");

    const { graphHintsFromHits, followupsFromGraph } = await import("./link-intelligence.js");
    const graph_hints = await graphHintsFromHits(
      this,
      userId,
      hits.map((h) => h.path),
      allowed,
    );
    const suggested_followups = followupsFromGraph(graph_hints, topic);

    return { topic, notes, text, sources, coverage, suggested_followups, graph_hints };
  }
}
