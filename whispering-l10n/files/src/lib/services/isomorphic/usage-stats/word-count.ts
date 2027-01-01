// Matches each CJK character (Han, Hiragana, Katakana, Hangul) individually as 1 word,
// OR a contiguous non-CJK alphanumeric word (allowing internal contractions, hyphens,
// and version/decimal dots like `don't`, `Qwen3-ASR`, `v0.1.0`, `3.14`).
const CJK_CHAR_CLASS =
	'[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
const NON_CJK_ALNUM = `(?:(?!${CJK_CHAR_CLASS})[\\p{L}\\p{N}])`;
const DICTATION_WORD_RE = new RegExp(
	`${CJK_CHAR_CLASS}|${NON_CJK_ALNUM}+(?:['’.-]${NON_CJK_ALNUM}+)*`,
	'gu',
);

/**
 * Count spoken/transcribed words across Chinese, Japanese, Korean, and Latin/numeric text.
 * Pure punctuation and whitespace contribute 0.
 */
export function countDictationWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	let count = 0;
	for (const _ of trimmed.matchAll(DICTATION_WORD_RE)) {
		count += 1;
	}
	return count;
}

/**
 * Format a date into a local calendar `YYYY-MM-DD` key so daily counters reset
 * cleanly at local midnight (never UTC midnight).
 */
export function toLocalDateKey(input: Date | string | number = new Date()): string {
	const parsed = input instanceof Date ? input : new Date(input);
	const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}
