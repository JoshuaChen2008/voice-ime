import { type } from 'arktype';
import { nanoid } from 'nanoid/non-secure';

export const DEFAULT_AGENT_WRITEBACK_PORT = 8179;
export const ADAPTIVE_ACTIVE_CONFIDENCE = 0.5;
export const AUTO_APPLY_THRESHOLD_DEFAULT = 3;
export const AUTO_APPLY_THRESHOLD_TWO_CHAR_CJK = 5;
export const MAX_RECENT_LEARNING_EVENTS = 50;

export const HotwordCategory = type(
	'"general" | "tech" | "person" | "product" | "correction"',
);
export type HotwordCategory = typeof HotwordCategory.infer;

// Keep `'auto'` in the union for 100% compatibility with existing v0.7–v0.9 stores and unit tests;
// `'auto'` and `'auto_history'` are treated identically in recall, extraction, consolidation, and UI.
export const HotwordSource = type(
	'"manual" | "auto" | "auto_history" | "user_edit" | "agent"',
);
export type HotwordSource = typeof HotwordSource.infer;

export const SOURCE_WEIGHTS: Record<HotwordSource, number> = {
	manual: 3.0,
	agent: 2.0,
	user_edit: 1.0,
	auto: 0.35,
	auto_history: 0.35,
};

export function isHistoryAutoSource(source: HotwordSource): boolean {
	return source === 'auto' || source === 'auto_history';
}

export function isAutomaticSource(source: HotwordSource): boolean {
	return source !== 'manual';
}

export function computeConfidence(votes: number, rejections: number): number {
	const raw = 1 - Math.exp(-Math.max(0, votes)) - 0.35 * Math.max(0, rejections);
	return Math.max(0, Math.min(1, Number(raw.toFixed(4))));
}

export const AliasEvidence = type({
	alias: 'string > 0',
	votes: 'number >= 0',
	userVotes: 'number.integer >= 0',
	rejections: 'number.integer >= 0',
	autoApply: 'boolean',
	/** True when user explicitly set autoApply in UI; automatic votes must not flip it (reverse-edit still disables it). */
	ownerLockedAutoApply: 'boolean',
	lastSeenAt: 'string | null',
});
export type AliasEvidence = typeof AliasEvidence.infer;

export const BlockedPair = type({
	wrong: 'string > 0',
	right: 'string > 0',
});
export type BlockedPair = typeof BlockedPair.infer;

export const HotwordEntry = type({
	id: 'string > 0',
	term: 'string > 0',
	aliases: 'string[]',
	category: HotwordCategory,
	note: 'string',
	source: HotwordSource,
	confidence: '0 <= number <= 1',
	enabled: 'boolean',
	pinned: 'boolean',
	userEdited: 'boolean',
	'staleCandidate?': 'boolean',
	hitCount: 'number.integer >= 0',
	lastSeenAt: 'string | null',
	createdAt: 'string',
	updatedAt: 'string',
	// --- Track 4 additive fields (optional on disk, always normalized by canonicalStore) ---
	'votes?': 'number >= 0',
	'userVotes?': 'number.integer >= 0',
	'rejections?': 'number.integer >= 0',
	'sourceCounts?': 'Record<string, number>',
	'autoApply?': 'boolean',
	'aliasEvidence?': AliasEvidence.array(),
});
export type HotwordEntry = typeof HotwordEntry.infer;
export type EntryFields = Pick<
	HotwordEntry,
	'term' | 'aliases' | 'category' | 'note' | 'enabled' | 'pinned'
>;

export const DictionarySettings = type({
	autoInject: 'boolean',
	autoExtractEnabled: 'boolean',
	autoExtractBatchSize: 'number.integer >= 1',
	autoEnableConfidence: '0.55 <= number <= 1',
	extractorModel: 'string',
	extractorBaseUrl: 'string',
	// --- Track 4 independent toggles ---
	'autoLearnFromEdits?': 'boolean',
	'autoApplyEnabled?': 'boolean',
	'agentWritebackEnabled?': 'boolean',
	'agentWritebackPort?': '1024 <= number.integer <= 65535',
	'agentWritebackToken?': 'string',
});
export type DictionarySettings = typeof DictionarySettings.infer;

export type ResolvedDictionarySettings = Required<DictionarySettings>;

export function resolveDictionarySettings(
	settings?: Partial<DictionarySettings>,
): ResolvedDictionarySettings {
	return {
		autoInject: settings?.autoInject ?? true,
		autoExtractEnabled: settings?.autoExtractEnabled ?? true,
		autoExtractBatchSize: settings?.autoExtractBatchSize ?? 20,
		autoEnableConfidence: settings?.autoEnableConfidence ?? 0.8,
		extractorModel: settings?.extractorModel ?? '',
		extractorBaseUrl: settings?.extractorBaseUrl ?? '',
		autoLearnFromEdits: settings?.autoLearnFromEdits ?? true,
		autoApplyEnabled: settings?.autoApplyEnabled ?? true,
		agentWritebackEnabled: settings?.agentWritebackEnabled ?? false,
		agentWritebackPort:
			settings?.agentWritebackPort ?? DEFAULT_AGENT_WRITEBACK_PORT,
		agentWritebackToken: settings?.agentWritebackToken ?? '',
	};
}

export const DictionaryStore = type({
	version: '1',
	updatedAt: 'string',
	settings: DictionarySettings,
	entries: HotwordEntry.array(),
	blocklist: 'string[]',
	'blockedPairs?': BlockedPair.array(),
});
export type DictionaryStore = typeof DictionaryStore.infer;

export const LearningEvent = type({
	id: 'string > 0',
	ts: 'string',
	kind: '"user_edit" | "agent" | "rejection" | "auto_apply_promoted" | "manual_quick_correct"',
	wrong: 'string',
	right: 'string',
	entryId: 'string | null',
	targetApp: 'string | null',
	detail: 'string',
	reverted: 'boolean',
});
export type LearningEvent = typeof LearningEvent.infer;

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
	'recentLearningEvents?': LearningEvent.array(),
});
export type ExtractorState = typeof ExtractorState.infer;

export function defaultStore(): DictionaryStore {
	return {
		version: 1,
		updatedAt: new Date().toISOString(),
		entries: [],
		blocklist: [],
		blockedPairs: [],
		settings: resolveDictionarySettings(),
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
		recentLearningEvents: [],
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
	const source: HotwordSource = fields.source ?? 'manual';
	const defaultVotes =
		source === 'manual'
			? SOURCE_WEIGHTS.manual
			: source === 'agent'
				? SOURCE_WEIGHTS.agent
				: source === 'user_edit'
					? SOURCE_WEIGHTS.user_edit
					: (fields.confidence ?? 0.5);
	const aliases = cleanAliases(fields.term, fields.aliases ?? []);
	const aliasEvidence = fields.aliasEvidence ?? [];
	return {
		id: nanoid(),
		category: 'general',
		note: '',
		enabled: true,
		pinned: false,
		source,
		confidence: 1,
		userEdited: false,
		hitCount: 0,
		lastSeenAt: null,
		createdAt: now,
		updatedAt: now,
		votes: defaultVotes,
		userVotes: source === 'user_edit' ? 1 : 0,
		rejections: 0,
		sourceCounts: { [source === 'auto' ? 'auto_history' : source]: 1 },
		autoApply: aliasEvidence.some((ev) => ev.autoApply),
		aliasEvidence,
		...fields,
		term: fields.term.trim(),
		aliases,
	};
}
