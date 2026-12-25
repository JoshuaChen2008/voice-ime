import { withinTwoEdits } from './matching';
import { fuzzySyllable, pinyin } from './pinyin';
import type { HotwordCategory } from './schema';

export const LEARN_MAX_LEN = 48;
export const NOTE_MAX_CODE_POINTS = 60;

const CJK_CHAR_RE = /[\u3400-\u9fff]/;
const CJK_RUN_RE = /[\u3400-\u9fff]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9.\-_+']*/g;
const NUMERIC_RE = /^[\d.,%\s零〇一二两三四五六七八九十百千万亿点]+$/;
const EDGE_PUNCT_RE = /^[\s\p{P}\p{S}_]+|[\s\p{P}\p{S}_]+$/gu;
const INNER_BAD_RE = /[^\p{L}\p{N}\s.\-+']/u;
const IME_STUB_RE = /^[a-z]+('[a-z]+)+$/i;

// Function characters whose homophone swaps are grammar (他/它, 的/得), not vocabulary.
const FUNCTION_CHARS = new Set(Array.from('他她它的得地在再做作那哪么吗嘛呢吧啊呀了啦'));

const COMMON_ALLCAPS = new Set([
	'OK',
	'AI',
	'PM',
	'AM',
	'TV',
	'ID',
	'UI',
	'IT',
	'US',
	'UK',
	'THE',
	'AND',
	'LOL',
	'OMG',
]);

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

const RETRO_INITIALS = new Set([
	'zh',
	'ch',
	'sh',
	'r',
	'z',
	'c',
	's',
	'j',
	'q',
	'x',
]);

const PHON_REPLACEMENTS: readonly [string, string][] = [
	['ph', 'f'],
	['ck', 'k'],
	['sch', 'sk'],
	['tion', 'sn'],
	['sh', 's'],
	['ch', 'k'],
];

const PHON_CHAR_MAP: Record<string, string> = {
	c: 'k',
	q: 'k',
	g: 'k',
	x: 'ks',
	z: 's',
	b: 'p',
	d: 't',
	v: 'f',
};

const COARSE_MAP: Record<string, string> = {
	f: 'p',
	v: 'p',
	b: 'p',
	k: 't',
	d: 't',
	g: 't',
	z: 's',
};

const LETTER_CLASS: Record<string, string> = {};
for (const [cls, letters] of [
	['ee', 'bcdegptvz'],
	['ay', 'ajk'],
	['eh', 'flmnsx'],
	['ai', 'iy'],
	['oo', 'quw'],
	['o', 'o'],
	['ar', 'r'],
	['aitch', 'h'],
] as const) {
	for (const ch of letters) LETTER_CLASS[ch] = cls;
}

/**
 * Strip control chars, zero-width fillers, and template delimiters (`{{`/`}}`)
 * to prevent prompt injection via agent or edit-learned terms/notes.
 */
export function sanitizeLexiconText(raw: string, maxCodePoints: number): string {
	return Array.from(
		(raw || '')
			.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u2060\ufeff\ufffc]/g, ' ')
			.replace(/\{\{|\}\}/g, '')
			.replace(/\s+/g, ' ')
			.trim(),
	)
		.slice(0, maxCodePoints)
		.join('')
		.trimEnd();
}

export function cleanPairSide(raw: string): string {
	const sanitized = sanitizeLexiconText(raw, LEARN_MAX_LEN + 16);
	return sanitized.replace(EDGE_PUNCT_RE, '').trim();
}

export function isCjkText(text: string): boolean {
	return Boolean(text) && !/[A-Za-z0-9]/.test(text) && CJK_CHAR_RE.test(text);
}

export function isAsciiText(text: string): boolean {
	return Boolean(text) && !CJK_CHAR_RE.test(text) && /[A-Za-z]/.test(text);
}

export function cjkLength(text: string): number {
	return (text.match(/[\u3400-\u9fff]/g) ?? []).length;
}

export function isPureTwoCharCjk(text: string): boolean {
	return isCjkText(text) && Array.from(text).length === 2 && cjkLength(text) === 2;
}

export function isPunctOrSpace(text: string): boolean {
	return !/[A-Za-z0-9\u3400-\u9fff]/.test(text);
}

export function compactAscii(text: string): string {
	return (text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function looksLikeIdentifier(token: string): boolean {
	const t = token.replace(/^[.\-_+']+|[.\-_+']+$/g, '');
	if (t.length < 2 || !/[A-Za-z]/.test(t)) return false;
	if (/[a-z][A-Z]/.test(t)) return true; // CamelCase: TypeScript, DeepSeek
	if (/\d/.test(t) && /[A-Za-z]/.test(t) && t.length >= 3) return true; // Qwen3, gpt4o
	if (/[A-Za-z][.\-_][A-Za-z]/.test(t)) return true; // voice-ime, server.py
	if (
		t === t.toUpperCase() &&
		t !== t.toLowerCase() &&
		t.length >= 2 &&
		t.length <= 8 &&
		!COMMON_ALLCAPS.has(t)
	) {
		return true;
	}
	return false;
}

function collapseRepeats(text: string): string {
	let out = '';
	for (const ch of text) {
		if (!out || out[out.length - 1] !== ch) out += ch;
	}
	return out;
}

/** English consonant skeleton: drop vowels/w/h/y, devoice stops/fricatives, collapse repeats. */
export function phonKey(text: string): string {
	let s = compactAscii(text);
	for (const [from, to] of PHON_REPLACEMENTS) {
		s = s.replaceAll(from, to);
	}
	let out = '';
	for (const ch of s) {
		if ('aeiouywh'.includes(ch)) continue;
		const mapped = PHON_CHAR_MAP[ch] ?? ch;
		for (const c of mapped) {
			if (!out || out[out.length - 1] !== c) out += c;
		}
	}
	return out;
}

function coarseSkeleton(text: string): string {
	const pk = phonKey(text);
	let mapped = '';
	for (const ch of pk) mapped += COARSE_MAP[ch] ?? ch;
	return collapseRepeats(mapped);
}

export function headsMatch(a: string, b: string): boolean {
	if (!a || !b) return false;
	return a[0] === b[0] || (VOWELS.has(a[0]!) && VOWELS.has(b[0]!));
}

export function letterRhymeKey(text: string): string {
	const toks = text.match(ASCII_TOKEN_RE) ?? [];
	if (!toks.some((t) => t.length === 1 && /[A-Za-z]/.test(t))) return '';
	return toks
		.map((t) =>
			t.length === 1 && /[A-Za-z]/.test(t)
				? `<${LETTER_CLASS[t.toLowerCase()] ?? t.toLowerCase()}>`
				: t.toLowerCase(),
		)
		.join(' ');
}

/** Normalized LCS sequence similarity ratio `2 * LCS / (len(a) + len(b))` (matches Python SequenceMatcher scale). */
export function sequenceRatio<T>(a: readonly T[] | string, b: readonly T[] | string): number {
	const arrA = typeof a === 'string' ? Array.from(a) : a;
	const arrB = typeof b === 'string' ? Array.from(b) : b;
	const n = arrA.length;
	const m = arrB.length;
	if (n === 0 || m === 0) return 0;
	let prev = new Int32Array(m + 1);
	let curr = new Int32Array(m + 1);
	for (let i = 1; i <= n; i++) {
		curr[0] = 0;
		const ai = arrA[i - 1];
		for (let j = 1; j <= m; j++) {
			if (ai === arrB[j - 1]) {
				curr[j] = prev[j - 1]! + 1;
			} else {
				curr[j] = prev[j]! >= curr[j - 1]! ? prev[j]! : curr[j - 1]!;
			}
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return (2 * prev[m]!) / (n + m);
}

function syllableInitial(syl: string): string {
	const m = /^[^aeiouv]*/.exec(syl);
	return m ? m[0] : '';
}

export function syllablesClose(a: string, b: string): boolean {
	const fa = fuzzySyllable(a);
	const fb = fuzzySyllable(b);
	if (
		fa === fb ||
		(fa === 'yi' && fb === 'li') ||
		(fa === 'li' && fb === 'yi')
	) {
		return true;
	}
	const ia = syllableInitial(fa);
	const ib = syllableInitial(fb);
	if (!ia || ia !== ib) return false;
	return (
		sequenceRatio(fa.slice(ia.length), fb.slice(ib.length)) >= 0.5 ||
		withinTwoEdits(fa, fb)
	);
}

export function syllablesLoose(a: string, b: string): boolean {
	if (syllablesClose(a, b)) return true;
	const ia = syllableInitial(a);
	const ib = syllableInitial(b);
	return (
		RETRO_INITIALS.has(ia) &&
		RETRO_INITIALS.has(ib) &&
		/(?:n|ng)$/.test(a) === /(?:n|ng)$/.test(b)
	);
}

export function englishSyllables(text: string): number {
	const matches = compactAscii(text).match(/[aeiouy]+/g);
	return Math.max(1, matches ? matches.length : 1);
}

export function romanizeCjk(text: string): string {
	return (text || '').replace(CJK_RUN_RE, (run) => pinyin(run).join(''));
}

export function isRecallableSurface(text: string): boolean {
	const cleaned = cleanPairSide(text);
	if (!cleaned) return false;
	if (isCjkText(cleaned)) return cjkLength(cleaned) >= 2;
	const comp = compactAscii(cleaned);
	return comp.length >= 3 || looksLikeIdentifier(cleaned);
}

export type ClassificationMode = 'strict' | 'explicit';

export type PairClassification = {
	accepted: boolean;
	weightMult: number;
	wrong: string;
	right: string;
	reason?: string;
};

function hasOnlyFunctionCharDiffs(w: string, r: string): boolean {
	const aw = Array.from(w);
	const ar = Array.from(r);
	if (aw.length !== ar.length) return false;
	let hasDiff = false;
	for (let i = 0; i < aw.length; i++) {
		if (aw[i] === ar[i]) continue;
		hasDiff = true;
		if (!FUNCTION_CHARS.has(aw[i]!) || !FUNCTION_CHARS.has(ar[i]!)) {
			return false;
		}
	}
	return hasDiff;
}

function strictSoundAlike(w: string, r: string): { ok: boolean; mult: number } {
	if (isCjkText(w) && isCjkText(r)) {
		const sw = pinyin(w);
		const sr = pinyin(r);
		if (sw.length < 2 || sr.length < 2) return { ok: false, mult: 0 };
		const fw = sw.map(fuzzySyllable);
		const fr = sr.map(fuzzySyllable);
		if (sequenceRatio(fw, fr) >= 0.7) return { ok: true, mult: 1.0 };
		if (
			sw.length === sr.length &&
			syllableInitial(fw[0]!) === syllableInitial(fr[0]!)
		) {
			const allClose = sw.every((syl, idx) => syllablesClose(syl, sr[idx]!));
			if (allClose) return { ok: true, mult: 0.8 };
		}
		return { ok: false, mult: 0 };
	}

	if (isAsciiText(w) && isAsciiText(r)) {
		const cw = compactAscii(w);
		const cr = compactAscii(r);
		if (cw && cw === cr) return { ok: true, mult: 1.0 };
		const sim = Math.max(
			sequenceRatio(cw, cr),
			sequenceRatio(phonKey(w), phonKey(r)) * 0.9,
		);
		if (sim >= 0.6) return { ok: true, mult: 1.0 };
		const lk = letterRhymeKey(w);
		if (lk && lk === letterRhymeKey(r)) return { ok: true, mult: 0.9 };
		return { ok: false, mult: 0 };
	}

	// Cross-script CJK -> ASCII (e.g., 威斯普林 -> Whispering, 千问 -> Qwen)
	if (isCjkText(w) && isAsciiText(r)) {
		const lenW = cjkLength(w);
		const targetLooksNamed = looksLikeIdentifier(r) || /^[A-Z]/.test(r);
		if (lenW < 2 || lenW > 6 || !targetLooksNamed) return { ok: false, mult: 0 };
		const sylR = englishSyllables(r);
		if (lenW < sylR - 1 || lenW > sylR + 2) return { ok: false, mult: 0 };
		const roman = pinyin(w).join('');
		const cr = compactAscii(r);
		if (!headsMatch(roman, cr)) return { ok: false, mult: 0 };
		if (
			sequenceRatio(roman, cr) >= 0.45 ||
			sequenceRatio(coarseSkeleton(roman), coarseSkeleton(cr)) >= 0.6
		) {
			return { ok: true, mult: 0.65 };
		}
		return { ok: false, mult: 0 };
	}

	// Cross-script ASCII -> CJK (e.g., qwen -> 千问)
	if (isAsciiText(w) && isCjkText(r)) {
		const lenR = cjkLength(r);
		const cw = compactAscii(w);
		if (lenR < 2 || lenR > 4 || cw.length < 3 || cw.length > 12) {
			return { ok: false, mult: 0 };
		}
		const sylW = englishSyllables(w);
		if (lenR < sylW - 1 || lenR > sylW + 2) return { ok: false, mult: 0 };
		const roman = pinyin(r).join('');
		if (!headsMatch(cw, roman)) return { ok: false, mult: 0 };
		if (
			sequenceRatio(cw, roman) >= 0.45 ||
			sequenceRatio(coarseSkeleton(cw), coarseSkeleton(roman)) >= 0.6
		) {
			return { ok: true, mult: 0.5 };
		}
		return { ok: false, mult: 0 };
	}

	// Mixed CJK+ASCII pair (e.g., "Qwen三" -> "Qwen3" or "维斯普林Pro" -> "Whispering Pro")
	const cw = compactAscii(romanizeCjk(w));
	const cr = compactAscii(romanizeCjk(r));
	if (cw.length >= 3 && cr.length >= 3 && headsMatch(cw, cr)) {
		if (sequenceRatio(cw, cr) >= 0.65) return { ok: true, mult: 0.8 };
	}

	return { ok: false, mult: 0 };
}

function explicitSoundAlike(w: string, r: string): boolean {
	if (isCjkText(w) && isCjkText(r)) {
		const sw = pinyin(w);
		const sr = pinyin(r);
		if (sw.length !== sr.length || sw.length < 2) return false;
		if (!sw.every((syl, idx) => syllablesLoose(syl, sr[idx]!))) return false;
		if (hasOnlyFunctionCharDiffs(w, r)) return false;
		const exactFuzzy = sw.filter(
			(syl, idx) => fuzzySyllable(syl) === fuzzySyllable(sr[idx]!),
		).length;
		return exactFuzzy * 2 >= sw.length;
	}

	const cw = compactAscii(romanizeCjk(w));
	const cr = compactAscii(romanizeCjk(r));
	if (cw.length < 3 || cr.length < 3 || !headsMatch(cw, cr)) return false;
	if (sequenceRatio(cw, cr) >= 0.6) return true;
	const kw = coarseSkeleton(cw);
	const kr = coarseSkeleton(cr);
	return (
		Math.min(kw.length, kr.length) >= 3 &&
		Math.abs(englishSyllables(cw) - englishSyllables(cr)) <= 1 &&
		sequenceRatio(kw, kr) >= 0.75
	);
}

/**
 * Validate and score a `(wrong -> right)` ASR correction candidate.
 * - `mode: 'strict'` is used for automatic post-paste `user_edit` observations.
 * - `mode: 'explicit'` is used for `POST /v1/lexicon/learn` and `QuickCorrectDialog`.
 */
export function classifyCorrectionPair(
	rawWrong: string,
	rawRight: string,
	mode: ClassificationMode = 'strict',
	force = false,
): PairClassification {
	const sanitizedWrong = sanitizeLexiconText(rawWrong, LEARN_MAX_LEN + 1);
	const sanitizedRight = sanitizeLexiconText(rawRight, LEARN_MAX_LEN + 1);
	if (!sanitizedWrong || !sanitizedRight) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: sanitizedWrong,
			right: sanitizedRight,
			reason: 'empty',
		};
	}
	if (
		Array.from(sanitizedWrong).length > LEARN_MAX_LEN ||
		Array.from(sanitizedRight).length > LEARN_MAX_LEN
	) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: sanitizedWrong,
			right: sanitizedRight,
			reason: 'too_long',
		};
	}

	const w = cleanPairSide(sanitizedWrong);
	const r = cleanPairSide(sanitizedRight);
	if (!w || !r) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'punct_only',
		};
	}
	if (w === r) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'identical',
		};
	}
	if (!isRecallableSurface(w) && !isRecallableSurface(r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'too_short',
		};
	}
	if (IME_STUB_RE.test(w) || IME_STUB_RE.test(r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'ime_composition_stub',
		};
	}

	if (force) {
		// Even forced agent pairs enforce length, non-empty, recallable surface, and non-identical.
		return { accepted: true, weightMult: 0.8, wrong: w, right: r };
	}

	if (INNER_BAD_RE.test(w) || INNER_BAD_RE.test(r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'inner_punctuation',
		};
	}
	if (NUMERIC_RE.test(w) || NUMERIC_RE.test(r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'numeric',
		};
	}
	if (isPunctOrSpace(w) || isPunctOrSpace(r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'punct_only',
		};
	}
	if (isCjkText(w) && isCjkText(r) && hasOnlyFunctionCharDiffs(w, r)) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'function_word',
		};
	}
	if (
		isAsciiText(w) &&
		isAsciiText(r) &&
		w.toLowerCase() === r.toLowerCase() &&
		!looksLikeIdentifier(r)
	) {
		return {
			accepted: false,
			weightMult: 0,
			wrong: w,
			right: r,
			reason: 'plain_casing',
		};
	}

	const strict = strictSoundAlike(w, r);
	if (strict.ok) {
		return { accepted: true, weightMult: strict.mult, wrong: w, right: r };
	}
	if (mode === 'explicit' && explicitSoundAlike(w, r)) {
		return { accepted: true, weightMult: 0.7, wrong: w, right: r };
	}

	return {
		accepted: false,
		weightMult: 0,
		wrong: w,
		right: r,
		reason: 'not_sound_alike',
	};
}

/** Map external / Murmur category names cleanly into Whispering `HotwordCategory`. */
export function mapExternalCategory(raw?: string | null): HotwordCategory {
	const norm = (raw || '').trim().toLowerCase();
	switch (norm) {
		case 'tech':
		case 'model':
			return 'tech';
		case 'person':
			return 'person';
		case 'product':
		case 'project':
			return 'product';
		case 'correction':
			return 'correction';
		default:
			return 'general';
	}
}
