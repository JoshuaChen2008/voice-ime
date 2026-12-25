import type { PunctuationStyle } from '../context/types';

const WRAPPER_TAG_RE =
	/^\s*<(transcript|selected|replacement|output|final)>\s*([\s\S]*?)\s*<\/\1>\s*$/i;
const ABBREV_END_RE =
	/(?:Mr|Mrs|Ms|Dr|Prof|Jr|Sr|vs|etc|e\.g|i\.e|Inc|Ltd|Co)\.$/i;
const TRAILING_SINGLE_DOT_RE = /(?<!\.)\.$/;

// Protected technical tokens masked before optional half-width casual punctuation conversion
// so URLs, Windows paths, filenames/domains, decimals, and timestamps are never corrupted.
const PROTECTED_TOKEN_RE =
	/https?:\/\/[^\s，。！？；：、]+|[A-Za-z]:\\[^\s，。！？；：、]+|\b[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+|\b\d+\.\d+\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

const CASUAL_NO_SPACE_AFTER = String.raw`[\s\)\]\}》】”’"'.,!?;:，。！？；：、]`;
const CASUAL_COMMA_MID_RE = new RegExp(
	`[，；、][ \\t]*(?!${CASUAL_NO_SPACE_AFTER}|$)`,
	'g',
);
const CASUAL_Q_MID_RE = new RegExp(
	`？[ \\t]*(?!${CASUAL_NO_SPACE_AFTER}|$)`,
	'g',
);
const CASUAL_EXCL_MID_RE = new RegExp(
	`！[ \\t]*(?!${CASUAL_NO_SPACE_AFTER}|$)`,
	'g',
);
const CASUAL_COLON_MID_RE = new RegExp(
	`：[ \\t]*(?!${CASUAL_NO_SPACE_AFTER}|$)`,
	'g',
);
const CASUAL_PERIOD_MID_RE = new RegExp(
	`。 [ \\t]*|。[ \\t]*(?!${CASUAL_NO_SPACE_AFTER}|$)`,
	'g',
);
const CASUAL_PERIOD_EOL_RE = /。[ \t]*(?=\r?\n)/g;

/**
 * Strips accidental outer `<transcript>`/`<final>`/`<output>`/`<replacement>` tags
 * if a custom LLM echoed structural prompt delimiters.
 */
export function stripXmlWrappers(text: string): string {
	let out = (text ?? '').trim();
	for (let i = 0; i < 2; i++) {
		const m = WRAPPER_TAG_RE.exec(out);
		if (!m) break;
		out = (m[2] ?? '').trim();
	}
	return out;
}

/**
 * Applies deterministic punctuation normalization for `casual` vs `formal`.
 *
 * - `formal`: returns text unchanged.
 * - `casual`: strips trailing declarative `。` or single `.` (preserving `...`,
 *   decimals like `5.6`, abbreviations like `Dr.`/`vs.`, and `?`/`!`).
 *   When `halfWidthCasual` is enabled, also normalizes full-width mid-sentence
 *   punctuation to half-width while masking URLs, paths, filenames, decimals, and times.
 */
export function applyPunctuationStyle(
	text: string,
	style: PunctuationStyle,
	options?: { halfWidthCasual?: boolean },
): string {
	if (!text || style !== 'casual') return text;

	let out = text.trim();
	if (!out) return out;

	if (options?.halfWidthCasual) {
		const saved: string[] = [];
		out = out.replace(PROTECTED_TOKEN_RE, (match) => {
			const idx = saved.push(match) - 1;
			return `\uE000${idx}\uE001`;
		});

		out = out.replace(CASUAL_COMMA_MID_RE, ', ');
		out = out.replace(/[，；、]/g, ',');
		out = out.replace(CASUAL_Q_MID_RE, '? ');
		out = out.replace(/？/g, '?');
		out = out.replace(CASUAL_EXCL_MID_RE, '! ');
		out = out.replace(/！/g, '!');
		out = out.replace(CASUAL_COLON_MID_RE, ': ');
		out = out.replace(/：/g, ':');
		out = out.replace(CASUAL_PERIOD_MID_RE, '. ');
		out = out.replace(CASUAL_PERIOD_EOL_RE, '');

		out = out.replace(
			/\uE000(\d+)\uE001/g,
			(_m, idx: string) => saved[Number(idx)] ?? '',
		);
	}

	out = out.trimEnd();
	if (out.endsWith('。')) {
		const stripped = out.replace(/。+$/, '').trimEnd();
		if (stripped) out = stripped;
	} else if (
		out.endsWith('.') &&
		!out.endsWith('..') &&
		!ABBREV_END_RE.test(out)
	) {
		const stripped = out.replace(TRAILING_SINGLE_DOT_RE, '').trimEnd();
		if (stripped) out = stripped;
	}

	return out;
}
