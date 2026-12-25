import { containsTerm, withinTwoEdits } from './matching';
import {
	compactAscii,
	headsMatch,
	isAsciiText,
	sanitizeLexiconText,
	sequenceRatio,
} from './phonetics';
import { phoneticMatcher, pinyin } from './pinyin';
import {
	isHistoryAutoSource,
	normalize,
	type DictionaryStore,
	type HotwordEntry,
	type HotwordSource,
} from './schema';

export type PromptContext = {
	systemBlock: string;
	userBlock: string;
	injectedEntryIds: string[];
};

const CJK_RUN_RE = /[\u3400-\u9fff]+/g;

function sourceRank(source: HotwordSource): number {
	switch (source) {
		case 'manual':
			return 0;
		case 'user_edit':
			return 1;
		case 'agent':
			return 2;
		case 'auto':
		case 'auto_history':
		default:
			return 3;
	}
}

function isOwnerConfirmed(entry: HotwordEntry): boolean {
	return !isHistoryAutoSource(entry.source);
}

function compareEntries(a: HotwordEntry, b: HotwordEntry, large: boolean) {
	const hits = b.hitCount - a.hitCount;
	const source = sourceRank(a.source) - sourceRank(b.source);
	return (
		Number(b.pinned) - Number(a.pinned) ||
		(large ? hits || source : source || hits) ||
		(a.term < b.term ? -1 : a.term > b.term ? 1 : 0)
	);
}

function formatEntry(entry: HotwordEntry) {
	const hints = [];
	const safeTerm = sanitizeLexiconText(entry.term, 64) || entry.term.trim();
	const safeAliases = entry.aliases
		.map((a) => sanitizeLexiconText(a, 64))
		.filter(Boolean);
	const safeNote = sanitizeLexiconText(entry.note, 80);
	if (safeAliases.length) hints.push(`易误听：${safeAliases.join('、')}`);
	if (safeNote) hints.push(`说明：${safeNote}`);
	return `- ${safeTerm}${hints.length ? `（${hints.join('；')}）` : ''}`.replace(
		/[\r\n]+/g,
		' ',
	);
}

function extractRomanizedCjkWindows(input: string): string[] {
	const windows: string[] = [];
	let budget = 300;
	for (const match of input.matchAll(CJK_RUN_RE)) {
		if (budget <= 0) break;
		const run = match[0].slice(0, budget);
		budget -= run.length;
		const syls = pinyin(run);
		for (const n of [2, 3, 4]) {
			for (let i = 0; i <= syls.length - n; i++) {
				windows.push(syls.slice(i, i + n).join(''));
			}
		}
	}
	return windows;
}

function dynamicEntries(input: string, candidates: HotwordEntry[]) {
	const text = normalize(input);
	const tokens = text.match(/[a-z0-9]{4,}/g) ?? [];
	const phonetic = phoneticMatcher(text);
	const romanWindows = extractRomanizedCjkWindows(input);

	function score(value: string, ownerConfirmed: boolean) {
		const key = normalize(value);
		if (containsTerm(text, key)) return 4;
		const sounds = phonetic(key);
		if (sounds === 2) return 3;
		if (
			key
				.match(/[a-z0-9]{4,}/g)
				?.some((word) => tokens.some((token) => withinTwoEdits(word, token)))
		) {
			return 2;
		}
		if (
			ownerConfirmed &&
			romanWindows.length > 0 &&
			isAsciiText(value)
		) {
			const comp = compactAscii(value);
			if (comp.length >= 4 && comp.length <= 14) {
				for (const roman of romanWindows) {
					if (headsMatch(roman, comp) && sequenceRatio(roman, comp) >= 0.6) {
						return 2.5;
					}
				}
			}
		}
		return sounds;
	}

	return candidates
		.map((entry) => {
			const confirmed = isOwnerConfirmed(entry);
			return {
				entry,
				score: entry.aliases.reduce(
					(best, alias) =>
						best === 4 ? best : Math.max(best, score(alias, confirmed)),
					score(entry.term, confirmed),
				),
			};
		})
		.filter((match) => match.score > 0)
		.sort(
			(a, b) =>
				b.score - a.score ||
				sourceRank(a.entry.source) - sourceRank(b.entry.source) ||
				b.entry.hitCount - a.entry.hitCount,
		)
		.slice(0, 25)
		.map((match) => match.entry);
}

export function buildHotwordPromptContext(
	input: string,
	store: DictionaryStore,
): PromptContext {
	const enabled = store.settings.autoInject
		? store.entries.filter((entry) => entry.enabled)
		: [];
	const large = enabled.length > 80;
	enabled.sort((a, b) => compareEntries(a, b, large));
	const core = large ? enabled.slice(0, 40) : enabled;
	const dynamic = large ? dynamicEntries(input, enabled.slice(40)) : [];
	return {
		systemBlock: core.map(formatEntry).join('\n'),
		userBlock: dynamic.map(formatEntry).join('\n'),
		injectedEntryIds: [...core, ...dynamic].map((entry) => entry.id),
	};
}

/**
 * Returns true if any enabled personal dictionary entry matches `input` via
 * alias, phonetic, or fuzzy edit-distance match (used to prevent `skip_llm` from
 * bypassing homophone repairs on short utterances like "威斯普林").
 */
export function hasDictionaryRecallCandidate(
	input: string,
	store: DictionaryStore,
): boolean {
	if (!store.settings.autoInject) return false;
	const text = normalize(input);
	if (!text) return false;
	const enabled = store.entries.filter((entry) => entry.enabled);
	if (enabled.length === 0) return false;

	const tokens = text.match(/[a-z0-9]{4,}/g) ?? [];
	const phonetic = phoneticMatcher(text);

	const matchesValue = (value: string, isCanonicalTerm: boolean) => {
		const key = normalize(value);
		if (!key) return false;
		// Exact canonical term already present verbatim needs no repair on its own
		if (containsTerm(text, key)) return !isCanonicalTerm;
		if (phonetic(key) > 0) return true;
		if (
			key
				.match(/[a-z0-9]{4,}/g)
				?.some((word) => tokens.some((token) => withinTwoEdits(word, token)))
		) {
			return true;
		}
		return false;
	};

	for (const entry of enabled) {
		if (matchesValue(entry.term, true)) return true;
		for (const alias of entry.aliases) {
			if (matchesValue(alias, false)) return true;
		}
	}
	return false;
}

/**
 * Select canonical enabled hotword terms for ASR vocabulary biasing
 * (deduped, priority-ordered, capped).
 *
 * Positional backwards-compatible signature aligned with Tracks 2, 3 & 4 (`#19`):
 * - Personal enabled terms take up to `limit` (default 80) when `autoInject` is enabled.
 * - Optional ephemeral `extraTerms` (e.g., Track 2 window title / screen OCR identifiers)
 *   are filtered against `store.blocklist`, deduplicated, and appended up to `totalCap` (default 96)
 *   without ever mutating `hotwords.json`.
 */
export function selectAsrVocabulary(
	store: DictionaryStore,
	limit = 80,
	extraTerms?: readonly string[],
	totalCap = 96,
): string[] {
	if (limit <= 0 || totalCap <= 0) return [];
	const blocked = new Set(store.blocklist.map(normalize));
	const seen = new Set<string>();
	const terms: string[] = [];

	if (store.settings.autoInject) {
		const enabled = store.entries.filter((entry) => entry.enabled);
		const large = enabled.length > limit;
		enabled.sort((a, b) => compareEntries(a, b, large));
		const personalCap = Math.min(limit, totalCap);
		for (const entry of enabled) {
			const term = entry.term.trim();
			if (!term) continue;
			const key = normalize(term);
			if (seen.has(key)) continue;
			seen.add(key);
			terms.push(term);
			if (terms.length >= personalCap) break;
		}
	}

	if (extraTerms?.length && terms.length < totalCap) {
		for (const raw of extraTerms) {
			const term = raw.trim();
			if (!term) continue;
			const key = normalize(term);
			if (blocked.has(key) || seen.has(key)) continue;
			seen.add(key);
			terms.push(term);
			if (terms.length >= totalCap) break;
		}
	}

	return terms;
}

/** Synchronously verify whether a newly learned `(wrong -> right)` entry is actively recalled. */
export function checkTermRecalled(
	store: DictionaryStore,
	wrong: string,
	right: string,
): { recalledInPrompt: boolean; includedInAsrVocabulary: boolean } {
	const rightKey = normalize(right);
	const ctx = buildHotwordPromptContext(wrong, store);
	const matchedEntry = store.entries.find(
		(e) => e.enabled && normalize(e.term) === rightKey,
	);
	const recalledInPrompt = Boolean(
		matchedEntry && ctx.injectedEntryIds.includes(matchedEntry.id),
	);
	const vocab = selectAsrVocabulary(store, 80);
	const includedInAsrVocabulary = vocab.some(
		(term) => normalize(term) === rightKey,
	);
	return { recalledInPrompt, includedInAsrVocabulary };
}
