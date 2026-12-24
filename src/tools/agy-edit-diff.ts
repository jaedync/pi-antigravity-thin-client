import { generateDiffString } from "@earendil-works/pi-coding-agent";

/**
 * What an edit keeps of a file. Pi holds every tool result of a session in memory and in the session
 * file, so an edit keeps the numbered diff lines that its card shows (the form in which Pi's own `edit`
 * tool stores `details.diff`), not the file before and after it.
 */
export interface AgyEditDiff {
	path: string;
	diff: string;
}

/** Both full texts: sessions from before {@link AgyEditDiff}, and files with most lines changed. */
export interface AgyEditTexts {
	path: string;
	oldText: string;
	newText: string;
}

export type AgyDiffPayload = AgyEditDiff | AgyEditTexts;

/**
 * Above this many changed lines, an edit keeps its texts. Its diff would hold about the same text, and
 * the time for a diff grows with the square of the changed lines (2,000: 0.3 s, 8,000: 5 s).
 */
const MAX_DIFFED_CHANGED_LINES = 2_000;

/** At least this many lines differ: the lines that only one of the texts has. A moved line does not count. */
function changedLinesAtLeast(oldText: string, newText: string): number {
	const counts = new Map<string, number>();
	for (const line of oldText.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
	for (const line of newText.split("\n")) counts.set(line, (counts.get(line) ?? 0) - 1);
	let changed = 0;
	for (const count of counts.values()) changed += Math.abs(count);
	return changed;
}

export function editDiff(path: string, oldText: string, newText: string): AgyDiffPayload {
	const isWholeFile = oldText === "" || newText === "";
	if (!isWholeFile && changedLinesAtLeast(oldText, newText) > MAX_DIFFED_CHANGED_LINES) {
		return { path, oldText, newText };
	}
	return { path, diff: generateDiffString(oldText, newText).diff };
}

/** The numbered diff lines of an edit, for Pi's `renderDiff`. */
export function editDiffLines(edit: AgyDiffPayload): string {
	return "diff" in edit ? edit.diff : generateDiffString(edit.oldText ?? "", edit.newText ?? "").diff;
}
