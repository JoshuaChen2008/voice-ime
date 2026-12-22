import { type } from 'arktype';
import { nanoid } from 'nanoid/non-secure';

export const HotwordCategory = type(
	'"general" | "tech" | "person" | "product" | "correction"',
);
export type HotwordCategory = typeof HotwordCategory.infer;

export const HotwordEntry = type({
	id: 'string > 0',
	term: 'string > 0',
	aliases: 'string[]',
	category: HotwordCategory,
	note: 'string',
	source: '"manual" | "auto"',
	confidence: '0 <= number <= 1',
	enabled: 'boolean',
	pinned: 'boolean',
	userEdited: 'boolean',
	'staleCandidate?': 'boolean',
	hitCount: 'number.integer >= 0',
	lastSeenAt: 'string | null',
	createdAt: 'string',
	updatedAt: 'string',
});
export type HotwordEntry = typeof HotwordEntry.infer;
export type EntryFields = Pick<
	HotwordEntry,
	'term' | 'aliases' | 'category' | 'note' | 'enabled' | 'pinned'
>;

const DictionarySettings = type({
	autoInject: 'boolean',
	autoExtractEnabled: 'boolean',
	autoExtractBatchSize: 'number.integer >= 1',
	autoEnableConfidence: '0.55 <= number <= 1',
	extractorModel: 'string',
	extractorBaseUrl: 'string',
});
export type DictionarySettings = typeof DictionarySettings.infer;

export const DictionaryStore = type({
	version: '1',
	updatedAt: 'string',
	settings: DictionarySettings,
	entries: HotwordEntry.array(),
	blocklist: 'string[]',
});
export type DictionaryStore = typeof DictionaryStore.infer;

const RunSummary = type({
	type: '"extract" | "consolidate"',
	ranAt: 'string',
	scannedCount: 'number',
	addedTerms: 'string[]',
	updatedTerms: 'string[]',
	mergedCount: 'number',
	flaggedStaleCount: 'number',
	'error?': 'string',
});
export type RunSummary = typeof RunSummary.infer;
export const ExtractorState = type({
	version: '1',
	lastProcessedTimestamp: 'string | null',
	processedRecordingIds: 'string[]',
	lastExtractAt: 'string | null',
	lastConsolidateAt: 'string | null',
	newEntriesSinceConsolidate: 'number',
	lastRunSummary: RunSummary.or('null'),
});
export type ExtractorState = typeof ExtractorState.infer;

export function defaultStore(): DictionaryStore {
	return {
		version: 1,
		updatedAt: new Date().toISOString(),
		entries: [],
		blocklist: [],
		settings: {
			autoInject: true,
			autoExtractEnabled: true,
			autoExtractBatchSize: 20,
			autoEnableConfidence: 0.8,
			extractorModel: '',
			extractorBaseUrl: '',
		},
	};
}

export function defaultState(): ExtractorState {
	return {
		version: 1,
		lastProcessedTimestamp: null,
		processedRecordingIds: [],
		lastExtractAt: null,
		lastConsolidateAt: null,
		newEntriesSinceConsolidate: 0,
		lastRunSummary: null,
	};
}

export function normalize(text: string) {
	return text.trim().toLowerCase();
}

export function cleanAliases(
	term: string,
	aliases: string[],
	blocklist: string[] = [],
) {
	const seen = new Set([normalize(term), '', ...blocklist]);
	return aliases
		.map((s) => s.trim())
		.filter((alias) => {
			const key = normalize(alias);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}

export function newEntry(
	fields: Partial<HotwordEntry> & { term: string },
): HotwordEntry {
	const now = new Date().toISOString();
	return {
		id: nanoid(),
		category: 'general',
		note: '',
		enabled: true,
		pinned: false,
		source: 'manual',
		confidence: 1,
		userEdited: false,
		hitCount: 0,
		lastSeenAt: null,
		createdAt: now,
		updatedAt: now,
		...fields,
		term: fields.term.trim(),
		aliases: cleanAliases(fields.term, fields.aliases ?? []),
	};
}
