import { BadRequestError } from "./errors.js";

/** One exact-text replacement inside a note body. */
export interface TextEdit {
  old_text: string;
  new_text: string;
}

export const MAX_TEXT_EDITS = 64;

/** Where `needle` starts in `haystack`, overlapping matches included, stopping at two. */
function firstTwo(haystack: string, needle: string): number[] {
  const found: number[] = [];
  let from = 0;
  while (found.length < 2) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    found.push(at);
    from = at + 1;
  }
  return found;
}

/**
 * Apply `edits` to `body` in order, each against the body as the edits before
 * it left it. Each `old_text` must occur exactly once at that point; otherwise
 * nothing is applied and a BadRequestError names the edit. Pure: the caller
 * decides whether to write.
 *
 * Splices by index instead of String.replace, so `$&`, `$1` and friends in
 * `new_text` land literally.
 */
export function applyTextEdits(body: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) throw new BadRequestError("edits is empty: nothing to change");
  if (edits.length > MAX_TEXT_EDITS) {
    throw new BadRequestError(`too many edits: ${edits.length} (at most ${MAX_TEXT_EDITS} per call)`);
  }
  let out = body;
  edits.forEach((edit, i) => {
    const n = i + 1;
    if (!edit.old_text) throw new BadRequestError(`edit ${n}: old_text is empty`);
    const hits = firstTwo(out, edit.old_text);
    if (hits.length === 0) {
      throw new BadRequestError(
        `edit ${n}: old_text not found in the note${i > 0 ? " (after the edits before it)" : ""}; nothing was written. Re-read the note and copy the text exactly.`,
      );
    }
    if (hits.length > 1) {
      throw new BadRequestError(
        `edit ${n}: old_text occurs more than once; nothing was written. Include more surrounding text so it matches exactly once.`,
      );
    }
    const at = hits[0]!;
    out = out.slice(0, at) + edit.new_text + out.slice(at + edit.old_text.length);
  });
  return out;
}
