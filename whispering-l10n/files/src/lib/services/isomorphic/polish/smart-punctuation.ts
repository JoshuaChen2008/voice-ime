import { stripInvisibleChars } from '../completion/output-guard';
import type { InlineEditContext } from '../context/types';

const INLINE_AFTER_PUNCT_RE = /^[，。！？；：、,.\!?;:）》】”"'\]\)]/;
const INLINE_TERMINAL_PUNCT_RE = /[。！？.!?]\s*$/;
const INLINE_INTERNAL_SENT_BREAK_RE = /[。！？!?]/;
const TRAILING_ASCII_PERIOD_RE = /(?<!\.)\.$/;
const ABBREV_END_RE =
	/(?:Mr|Mrs|Ms|Dr|Prof|Jr|Sr|vs|etc|e\.g|i\.e|Inc|Ltd|Co)\.$/i;
const OPENING_PUNCT = '([{“‘«「『（【';
const CLOSING_PUNCT = '.,;:!?)]}”’»、。，；：！？）」』】';

function isAsciiLetter(ch: string | undefined): boolean {
	if (!ch || ch.length !== 1) return false;
	const code = ch.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
	if (!ch || ch.length !== 1) return false;
	const code = ch.charCodeAt(0);
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57)
	);
}

function isPureAsciiEnglishToken(text: string): boolean {
	if (!text) return false;
	let hasLetter = false;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 128) return false;
		if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
			hasLetter = true;
		}
	}
	return hasLetter;
}

function isAsciiOrTypographyOnly(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 128) continue;
		const ch = text[i]!;
		if (!/\s/.test(ch) && !OPENING_PUNCT.includes(ch) && !CLOSING_PUNCT.includes(ch) && !'—–…·'.includes(ch)) {
			return false;
		}
	}
	return true;
}

function containsStructuredToken(text: string): boolean {
	return text.split(/\s+/).some((tok) => {
		if (!tok) return false;
		if (tok.includes('/')) return true;
		const stripped = tok.replace(/^[\p{P}]+|[\p{P}]+$/gu, '');
		return stripped.includes('.');
	});
}

function canRemovePeriod(text: string): boolean {
	if (text.endsWith('。')) {
		return !text.endsWith('。。') && text.length >= 2;
	}
	if (!text.endsWith('.') || text.endsWith('..')) return false;
	if (ABBREV_END_RE.test(text)) return false;
	const token = text.slice(0, -1).split(/\s+/).at(-1) ?? '';
	if (token.length <= 1 || !/^[A-Za-z]+$/.test(token)) return false;
	return token !== token.toUpperCase();
}

function needsSpaceBetween(left: string, right: string): boolean {
	if (
		/\s/.test(left) ||
		/\s/.test(right) ||
		OPENING_PUNCT.includes(left) ||
		CLOSING_PUNCT.includes(right)
	) {
		return false;
	}
	return (
		(isAsciiAlphaNum(left) || CLOSING_PUNCT.includes(left)) &&
		isAsciiAlphaNum(right)
	);
}

function adjustAsciiCapitalization(text: string, before: string): string {
	const first = text[0];
	if (!first || !isAsciiLetter(first)) return text;
	const tokenMatch = /^[A-Za-z'’]+/.exec(text);
	const token = tokenMatch?.[0] ?? first;
	// Preserve CamelCase, ALLCAPS, "I", "I'm"
	if (
		/[A-Z]/.test(token.slice(1)) ||
		token === 'I' ||
		token.startsWith("I'") ||
		token.startsWith('I’')
	) {
		return text;
	}
	const left = before.replace(/[ \t]+$/, '');
	const leftLast = left.at(-1);
	const startsSentence =
		left.length === 0 ||
		leftLast === '\n' ||
		leftLast === '\r' ||
		(leftLast !== undefined && '!?。！？'.includes(leftLast)) ||
		(left.endsWith('.') && canRemovePeriod(left));

	if (startsSentence && first >= 'a' && first <= 'z') {
		return first.toUpperCase() + text.slice(1);
	}
	if (
		!startsSentence &&
		first >= 'A' &&
		first <= 'Z' &&
		leftLast !== undefined &&
		isAsciiAlphaNum(leftLast)
	) {
		return first.toLowerCase() + text.slice(1);
	}
	return text;
}

export function isMidSentenceInline(
	before: string,
	selected: string,
	after: string,
): boolean {
	const visAfter = stripInvisibleChars(after);
	if (!visAfter.trim()) return false;
	const afterNoHws = visAfter.replace(/^[ \t]+/, '');
	if (!afterNoHws || afterNoHws[0] === '\n' || afterNoHws[0] === '\r') {
		return false;
	}
	if (INLINE_AFTER_PUNCT_RE.test(afterNoHws)) return true;
	const visSelected = stripInvisibleChars(selected).trimEnd();
	if (visSelected && INLINE_TERMINAL_PUNCT_RE.test(visSelected)) {
		return false;
	}
	// If there is non-newline continuation after caret/selection on the same line, treat as mid-sentence.
	return before.length > 0 || afterNoHws.length > 0;
}

/**
 * Keeps inline replacements flush with Chinese, punctuation, or existing spaces.
 * Adds a single leading/trailing space ONLY when a pure ASCII English token
 * directly touches an adjacent ASCII letter in `before` / `after` with no space.
 */
export function normalizeInlineBoundarySpaces(
	text: string,
	before: string,
	after: string,
): string {
	const core = text.replace(/^[ \t]+|[ \t]+$/g, '');
	if (!core) return '';
	const cb = stripInvisibleChars(before);
	const ca = stripInvisibleChars(after);
	const pureEn = isPureAsciiEnglishToken(core);
	const needLead =
		pureEn && isAsciiAlphaNum(core[0]) && isAsciiLetter(cb.at(-1));
	const needTrail =
		pureEn && isAsciiAlphaNum(core.at(-1)) && isAsciiLetter(ca[0]);
	return (needLead ? ' ' : '') + core + (needTrail ? ' ' : '');
}

/**
 * Defensive post-guard for accepted `inline_replace` outputs:
 * prevents mid-sentence replacements from ending with spurious periods/commas or stray spaces.
 */
export function sanitizeInlineReplacement(
	polished: string,
	before: string,
	selected: string,
	after: string,
): string {
	let text = (polished ?? '').trim();
	if (!text) return text;

	const ca = stripInvisibleChars(after);
	const caNoHws = ca.replace(/^[ \t]+/, '');
	const midSentence = isMidSentenceInline(before, selected, after);

	if (caNoHws && INLINE_AFTER_PUNCT_RE.test(caNoHws)) {
		text = text.replace(/[。！？，、；：,;!？?]+$/, '').trim();
		if (
			text.endsWith('.') &&
			!text.endsWith('..') &&
			!ABBREV_END_RE.test(text)
		) {
			text = text.replace(TRAILING_ASCII_PERIOD_RE, '').trim();
		}
		return normalizeInlineBoundarySpaces(text, before, after);
	}

	if (midSentence) {
		const bodyWithoutLast = text.slice(0, -1);
		if (!INLINE_INTERNAL_SENT_BREAK_RE.test(bodyWithoutLast)) {
			const selRstrip = stripInvisibleChars(selected).trimEnd();
			if (/[。？?!！]$/.test(text)) {
				text = text.slice(0, -1).trimEnd();
			} else if (
				text.endsWith('.') &&
				!text.endsWith('..') &&
				!ABBREV_END_RE.test(text)
			) {
				text = text.slice(0, -1).trimEnd();
			}
			if (
				(text.endsWith('，') || text.endsWith(',')) &&
				!selRstrip.endsWith('，') &&
				!selRstrip.endsWith(',')
			) {
				text = text.slice(0, -1).trimEnd();
			}
		}
	}

	return normalizeInlineBoundarySpaces(text, before, after);
}

/**
 * Bilingual paste-time boundary adjustment (mutates ONLY the paste payload, never saved text).
 *
 * - Path A (Pure ASCII/English): mirrors Murmur `SmartPunctuation.swift` (sentence capitalization,
 *   adjacent punctuation dedup, boundary spacing, code/URL/multiline bypass).
 * - Path B (ZH+EN mixed): never alters CJK casing or inserts CJK-CJK spaces; deduplicates
 *   identical adjacent punctuation at `after` boundary and adds a single space only when an
 *   ASCII token edge touches an ASCII letter in `before` / `after`.
 */
export function adjustSmartPunctuation(
	text: string,
	inlineContext: InlineEditContext | null | undefined,
): string {
	if (!text || !inlineContext) return text;
	const core = text.replace(/^[ \t]+|[ \t]+$/g, '');
	if (!core) return text;

	// Never mangle multiline, tab-indented, code, email, or URL/path snippets.
	if (
		/[\r\n\t]/.test(text) ||
		/[`{}\\]/.test(core) ||
		core.includes('@') ||
		containsStructuredToken(core)
	) {
		return text;
	}

	const before = stripInvisibleChars(inlineContext.before);
	const after = stripInvisibleChars(inlineContext.after);

	// Path A: Pure ASCII/English context + insertion
	if (
		isAsciiOrTypographyOnly(text) &&
		isAsciiOrTypographyOnly(before) &&
		isAsciiOrTypographyOnly(after)
	) {
		const left = before.at(-1);
		const right = after[0];
		if (isAsciiAlphaNum(left) && isAsciiAlphaNum(right)) {
			return ` ${core} `;
		}

		let result = adjustAsciiCapitalization(core, before);
		const afterLeadingWs = /^[\s]*/.exec(after)?.[0] ?? '';
		const sameLine = !/[\r\n]/.test(afterLeadingWs);
		const following = after.slice(afterLeadingWs.length);
		const last = result.at(-1);
		const next = following[0];

		if (
			sameLine &&
			last &&
			next &&
			'.,;:!?。！？'.includes(last) &&
			last === next &&
			!result.endsWith(last + last) &&
			!following.startsWith(next + next)
		) {
			result = result.slice(0, -1);
		} else if (
			sameLine &&
			next &&
			((next >= 'a' && next <= 'z') || ',;:!?、，；：！？'.includes(next)) &&
			canRemovePeriod(result)
		) {
			result = result.slice(0, -1);
		}
		if (!result) return text;

		let prefix = /^[ \t]*/.exec(text)?.[0] ?? '';
		let suffix = /[ \t]*$/.exec(text)?.[0] ?? '';
		if (left && /\s/.test(left)) prefix = '';
		if (right && (/\s/.test(right) || CLOSING_PUNCT.includes(right))) {
			suffix = '';
		}
		if (left && result[0]) {
			if (OPENING_PUNCT.includes(left)) prefix = '';
			else if (!prefix && needsSpaceBetween(left, result[0])) prefix = ' ';
		}
		if (result.at(-1) && right && !suffix && needsSpaceBetween(result.at(-1)!, right)) {
			suffix = ' ';
		}
		return prefix + result + suffix;
	}

	// Path B: Safe ZH+EN bilingual boundary normalization
	let result = core;
	const afterLeadingWs = /^[ \t]*/.exec(after)?.[0] ?? '';
	const sameLine = !/[\r\n]/.test(afterLeadingWs);
	const following = after.slice(afterLeadingWs.length);
	const last = result.at(-1);
	const next = following[0];
	if (
		sameLine &&
		last &&
		next &&
		'。，！？；：.,;:!?'.includes(last) &&
		last === next &&
		!result.endsWith(last + last) &&
		!following.startsWith(next + next)
	) {
		result = result.slice(0, -1);
	}
	if (!result) return text;

	const needLead = isAsciiAlphaNum(result[0]) && isAsciiLetter(before.at(-1));
	const needTrail = isAsciiAlphaNum(result.at(-1)) && isAsciiLetter(after[0]);
	return (needLead ? ' ' : '') + result + (needTrail ? ' ' : '');
}
