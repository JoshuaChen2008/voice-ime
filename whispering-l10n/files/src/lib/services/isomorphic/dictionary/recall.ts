import { containsTerm, withinTwoEdits } from './matching';
import { phoneticMatcher } from './pinyin';
import { normalize, type DictionaryStore, type HotwordEntry } from './schema';

export type PromptContext = {
	systemBlock: string;
	userBlock: string;
	injectedEntryIds: string[];
};

function compareEntries(a: HotwordEntry, b: HotwordEntry, large: boolean) {
	const hits = b.hitCount - a.hitCount;
	const source = Number(a.source === 'auto') - Number(b.source === 'auto');
	return (
		Number(b.pinned) - Number(a.pinned) ||
		(large ? hits || source : source || hits) ||
		(a.term < b.term ? -1 : a.term > b.term ? 1 : 0)
	);
}

function formatEntry(entry: HotwordEntry) {
	const hints = [];
	if (entry.aliases.length) hints.push(`易误听：${entry.aliases.join('、')}`);
	if (entry.note.trim()) hints.push(`说明：${entry.note.trim()}`);
	return `- ${entry.term}${hints.length ? `（${hints.join('；')}）` : ''}`.replace(
		/[\r\n]+/g,
		' ',
	);
}

function dynamicEntries(input: string, candidates: HotwordEntry[]) {
	const text = normalize(input);
	const tokens = text.match(/[a-z0-9]{4,}/g) ?? [];
	const phonetic = phoneticMatcher(text);
	function score(value: string) {
		const key = normalize(value);
		if (containsTerm(text, key)) return 4;
		const sounds = phonetic(key);
		if (sounds === 2) return 3;
		if (
			key
				.match(/[a-z0-9]{4,}/g)
				?.some((word) => tokens.some((token) => withinTwoEdits(word, token)))
		)
			return 2;
		return sounds;
	}
	return candidates
		.map((entry) => ({
			entry,
			score: entry.aliases.reduce(
				(best, alias) => (best === 4 ? best : Math.max(best, score(alias))),
				score(entry.term),
			),
		}))
		.filter((match) => match.score > 0)
		.sort((a, b) => b.score - a.score)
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

/** Select canonical enabled hotword terms for ASR vocabulary biasing (deduped, priority-ordered, capped). */
export function selectAsrVocabulary(
	store: DictionaryStore,
	limit = 80,
): string[] {
	if (!store.settings.autoInject || limit <= 0) return [];
	const enabled = store.entries.filter((entry) => entry.enabled);
	const large = enabled.length > limit;
	enabled.sort((a, b) => compareEntries(a, b, large));
	const seen = new Set<string>();
	const terms: string[] = [];
	for (const entry of enabled) {
		const term = entry.term.trim();
		if (!term) continue;
		const key = normalize(term);
		if (seen.has(key)) continue;
		seen.add(key);
		terms.push(term);
		if (terms.length >= limit) break;
	}
	return terms;
}
