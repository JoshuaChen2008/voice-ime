import { withinTwoEdits } from '../dictionary/matching';
import { fuzzySyllable, phoneticMatcher, pinyin } from '../dictionary/pinyin';
import { normalize } from '../dictionary/schema';
import type { ContextHomophoneHint } from './types';

const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9.\-_+']*/g;
const CJK_RUN_RE = /[\u3400-\u9fff]+/g;
const CJK_TEST_RE = /[\u3400-\u9fff]/;
const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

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
	'NEW',
	'ALL',
	'FOR',
	'NOT',
	'YOU',
	'ARE',
]);

export type ContextTextSources = {
	windowTitle?: string | null;
	inlineText?: string | null;
	screenText?: string | null;
};

/**
 * High-signal technical identifier detector (CamelCase, digit+letter >=3,
 * dotted/hyphenated/underscored names, or non-stopword ALLCAPS acronyms).
 */
export function looksLikeIdentifier(rawToken: string): boolean {
	const t = rawToken.replace(/^[.\-_+']+|[.\-_+']+$/g, '');
	if (t.length < 2 || !/[A-Za-z]/.test(t)) return false;
	if (/[a-z][A-Z]/.test(t)) return true; // CamelCase: SoftwareBitmap, TypeScript
	if (/\d/.test(t) && /[A-Za-z]/.test(t) && t.length >= 3) return true; // Qwen3, gpt4o
	if (/[A-Za-z][.\-_][A-Za-z]/.test(t)) return true; // server.py, voice-ime, ws_ex
	if (
		t === t.toUpperCase() &&
		/^[A-Z0-9]+$/.test(t) &&
		/[A-Z]/.test(t) &&
		t.length >= 2 &&
		t.length <= 8 &&
		!COMMON_ALLCAPS.has(t)
	) {
		return true;
	}
	return false;
}

function isPlainCapitalized(token: string): boolean {
	return token.length >= 4 && /^[A-Z][a-z]+$/.test(token);
}

function headsMatch(a: string, b: string): boolean {
	if (!a || !b) return false;
	return a[0] === b[0] || (VOWELS.has(a[0]!) && VOWELS.has(b[0]!));
}

/**
 * Extracts ranked high-signal ASCII/technical terms from windowTitle (weight 3),
 * inline edit text (weight 2), and screen OCR text (weight 1, capped to 6000 chars).
 */
export function extractContextTerms(
	sources: ContextTextSources,
	options?: { limit?: number; blocklist?: readonly string[] },
): string[] {
	const limit = options?.limit ?? 150;
	if (limit <= 0) return [];
	const blocked = new Set((options?.blocklist ?? []).map(normalize));

	const weightedInputs: Array<{ text: string; weight: number }> = [];
	if (sources.windowTitle?.trim()) {
		weightedInputs.push({ text: sources.windowTitle.slice(0, 300), weight: 3 });
	}
	if (sources.inlineText?.trim()) {
		weightedInputs.push({ text: sources.inlineText.slice(0, 1000), weight: 2 });
	}
	if (sources.screenText?.trim()) {
		weightedInputs.push({ text: sources.screenText.slice(0, 6000), weight: 1 });
	}

	if (weightedInputs.length === 0) return [];

	const counts = new Map<string, number>();
	const weightedScore = new Map<string, number>();
	const canonical = new Map<string, string>();
	const order: string[] = [];

	for (const { text, weight } of weightedInputs) {
		const matches = text.match(ASCII_TOKEN_RE);
		if (!matches) continue;
		for (const raw of matches) {
			const tok = raw.replace(/^[.\-_+']+|[.\-_+']+$/g, '');
			if (!tok || tok.length > 48) continue;
			const isId = looksLikeIdentifier(tok);
			if (!isId && !isPlainCapitalized(tok)) continue;

			const key = normalize(tok);
			if (!key || blocked.has(key)) continue;

			if (!counts.has(key)) {
				order.push(key);
				canonical.set(key, tok);
			} else if (isId && !looksLikeIdentifier(canonical.get(key)!)) {
				canonical.set(key, tok);
			}
			counts.set(key, (counts.get(key) ?? 0) + 1);
			weightedScore.set(key, (weightedScore.get(key) ?? 0) + weight);
		}
	}

	const kept = order.filter((key) => {
		const tok = canonical.get(key)!;
		// High-signal identifiers always kept; plain Capitalized words need either >=2 screen
		// sightings or higher-signal placement (windowTitle weight=3 / inlineText weight=2).
		return looksLikeIdentifier(tok) || (weightedScore.get(key) ?? 0) >= 2;
	});

	kept.sort(
		(a, b) =>
			(weightedScore.get(b) ?? 0) - (weightedScore.get(a) ?? 0) ||
			(counts.get(b) ?? 0) - (counts.get(a) ?? 0),
	);

	return kept.slice(0, limit).map((key) => canonical.get(key)!);
}

/**
 * Extracts up to `maxHints` ephemeral per-utterance homophone/fuzzy candidates from
 * windowTitle, inline edit text, and screen OCR text against `rawTranscript`.
 * Reuses `dictionary/pinyin.ts` & `dictionary/matching.ts` with a strict `budgetMs` cap.
 */
export function extractContextHomophoneHints(
	rawTranscript: string,
	sources: ContextTextSources,
	options?: {
		maxHints?: number;
		budgetMs?: number;
		blocklist?: readonly string[];
	},
): ContextHomophoneHint[] {
	const raw = rawTranscript.trim();
	if (!raw) return [];

	const maxHints = options?.maxHints ?? 6;
	const budgetMs = options?.budgetMs ?? 12;
	if (maxHints <= 0) return [];

	const nowMs = () =>
		typeof performance !== 'undefined' ? performance.now() : Date.now();
	const deadline = nowMs() + budgetMs;
	const blocked = new Set((options?.blocklist ?? []).map(normalize));

	const labeledSources: Array<{
		text: string;
		origin: ContextHomophoneHint['origin'];
	}> = [];
	if (sources.windowTitle?.trim()) {
		labeledSources.push({
			text: sources.windowTitle.slice(0, 300),
			origin: 'window_title',
		});
	}
	if (sources.inlineText?.trim()) {
		labeledSources.push({
			text: sources.inlineText.slice(0, 1000),
			origin: 'inline_context',
		});
	}
	if (sources.screenText?.trim()) {
		labeledSources.push({
			text: sources.screenText.slice(0, 6000),
			origin: 'screen_ocr',
		});
	}
	if (labeledSources.length === 0) return [];

	const hints: ContextHomophoneHint[] = [];
	const seenCandidates = new Set<string>();
	const seenSpans: string[] = [];

	const offer = (hint: ContextHomophoneHint) => {
		const key = normalize(hint.candidate);
		if (!key || blocked.has(key) || seenCandidates.has(key)) return;
		if (seenSpans.some((s) => s.includes(hint.span) || hint.span.includes(s))) {
			return;
		}
		seenCandidates.add(key);
		seenSpans.push(hint.span);
		hints.push(hint);
	};

	// 1. CJK homophone n-gram matching (3-6 chars, or 2 chars seen >= 2x)
	if (CJK_TEST_RE.test(raw) && nowMs() <= deadline) {
		const rawCjkWindows = new Map<number, Map<string, string>>();
		const rawRuns = raw.match(CJK_RUN_RE) ?? [];
		let rawBudget = 900;
		for (const run of rawRuns) {
			if (rawBudget <= 0) break;
			const clipped = run.slice(0, rawBudget);
			rawBudget -= clipped.length;
			const fz = pinyin(clipped).map(fuzzySyllable);
			const maxN = Math.min(6, clipped.length);
			for (let n = 2; n <= maxN; n++) {
				let bucket = rawCjkWindows.get(n);
				if (!bucket) {
					bucket = new Map();
					rawCjkWindows.set(n, bucket);
				}
				for (let i = 0; i <= clipped.length - n; i++) {
					const key = fz.slice(i, i + n).join('|');
					if (!bucket.has(key)) {
						bucket.set(key, clipped.slice(i, i + n));
					}
				}
			}
		}

		if (rawCjkWindows.size > 0) {
			const grams = new Map<
				string,
				{ count: number; fzKey: string; origin: ContextHomophoneHint['origin'] }
			>();
			let cjkBudget = 3000;
			for (const src of labeledSources) {
				if (cjkBudget <= 0 || nowMs() > deadline) break;
				const runs = src.text.match(CJK_RUN_RE) ?? [];
				for (const run of runs) {
					if (cjkBudget <= 0 || nowMs() > deadline) break;
					const clipped = run.slice(0, cjkBudget);
					cjkBudget -= clipped.length;
					const fz = pinyin(clipped).map(fuzzySyllable);
					const maxN = Math.min(6, clipped.length);
					for (let n = 2; n <= maxN; n++) {
						if (!rawCjkWindows.has(n)) continue;
						for (let i = 0; i <= clipped.length - n; i++) {
							const gram = clipped.slice(i, i + n);
							const prev = grams.get(gram);
							if (prev) {
								prev.count += 1;
							} else {
								grams.set(gram, {
									count: 1,
									fzKey: fz.slice(i, i + n).join('|'),
									origin: src.origin,
								});
							}
						}
					}
				}
			}

			const rawCharSet = new Set(raw);
			const sortedGrams = Array.from(grams.entries()).sort(
				(a, b) => b[0].length - a[0].length || b[1].count - a[1].count,
			);

			for (const [gram, meta] of sortedGrams) {
				if (hints.length >= maxHints || nowMs() > deadline) break;
				const n = gram.length;
				if (n === 2 && meta.count < 2) continue;
				if (raw.includes(gram)) continue;
				if (Array.from(gram).every((ch) => rawCharSet.has(ch))) continue;
				const matchedSpan = rawCjkWindows.get(n)?.get(meta.fzKey);
				if (!matchedSpan || matchedSpan === gram) continue;
				offer({
					span: matchedSpan,
					candidate: gram,
					origin: meta.origin,
					score: 0.9 + n * 0.05,
				});
			}
		}
	}

	// 2. ASCII fuzzy & cross-script phonetic matching for high-signal context identifiers
	if (hints.length < maxHints && nowMs() <= deadline) {
		const rawLower = normalize(raw);
		const rawAsciiTokens = raw.match(/[A-Za-z0-9]{4,}/g) ?? [];
		const phonetic = phoneticMatcher(rawLower);

		for (const src of labeledSources) {
			if (hints.length >= maxHints || nowMs() > deadline) break;
			const terms = extractContextTerms(
				src.origin === 'window_title'
					? { windowTitle: src.text }
					: src.origin === 'inline_context'
						? { inlineText: src.text }
						: { screenText: src.text },
				{ limit: 60, blocklist: options?.blocklist },
			);

			for (const term of terms) {
				if (hints.length >= maxHints || nowMs() > deadline) break;
				const key = normalize(term);
				if (!key || rawLower.includes(key)) continue;

				const compactTerm = key.replace(/[^a-z0-9]/g, '');
				// ASCII edit-distance match
				let matchedSpan: string | null = null;
				if (compactTerm.length >= 4) {
					for (const tok of rawAsciiTokens) {
						const tokLow = tok.toLowerCase();
						if (tokLow === compactTerm) {
							matchedSpan = null;
							break;
						}
						if (
							headsMatch(tokLow, compactTerm) &&
							withinTwoEdits(tokLow, compactTerm)
						) {
							matchedSpan = tok;
							break;
						}
					}
				}
				if (matchedSpan) {
					offer({
						span: matchedSpan,
						candidate: term,
						origin: src.origin,
						score: 0.85,
					});
					continue;
				}

				// Cross-script transliteration match (e.g., 威斯普林 -> Whispering)
				if (CJK_TEST_RE.test(raw) && /^[a-z]{4,}$/.test(compactTerm)) {
					if (phonetic(compactTerm) >= 2) {
						offer({
							span: term,
							candidate: term,
							origin: src.origin,
							score: 0.8,
						});
					}
				}
			}
		}
	}

	return hints.slice(0, maxHints);
}
