export interface MentionContext {
	/** Index of the leading "@" character. */
	start: number;
	/** End index of the mention token (exclusive). */
	end: number;
	/** Text typed after "@" (may be empty). */
	query: string;
}

/**
 * Find an active `@` mention token ending at the caret. A mention starts with
 * "@" at the beginning of the composer or after whitespace and contains no
 * whitespace or newline.
 */
export function findMentionContext(
	value: string,
	caret: number,
): MentionContext | null {
	if (caret < 0 || caret > value.length) return null;
	let start = caret;
	while (start > 0 && !/\s/.test(value[start - 1])) start--;
	const token = value.slice(start, caret);
	if (!token.startsWith("@")) return null;
	if (start > 0 && !/\s/.test(value[start - 1])) return null;
	const query = token.slice(1);
	if (query.includes("@")) return null;
	return { start, end: caret, query };
}

/** Replace a mention token with `@<notePath>` and a trailing space. */
export function replaceMention(
	value: string,
	context: MentionContext,
	notePath: string,
): { value: string; cursor: number } {
	const needsSpace =
		context.end >= value.length || !/\s/.test(value[context.end]);
	const insert = `@${notePath}${needsSpace ? " " : ""}`;
	return {
		value: value.slice(0, context.start) + insert + value.slice(context.end),
		cursor: context.start + insert.length,
	};
}
