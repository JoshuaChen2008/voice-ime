import type { Result } from 'wellcrafted/result';
import { defineMutation, defineQuery, queryClient } from '$lib/query/client';
import { services } from '$lib/services';
import {
	finalizePendingEditObservation,
	syncLexiconConfig,
} from '$lib/services/desktop/lexicon-bridge';
import { applyAutoApplyRules } from '$lib/services/isomorphic/dictionary/autoApply';
import type { DictionaryStore } from '$lib/services/isomorphic/dictionary/schema';
import {
	createExtractor,
	type ExtractOptions,
	resolveExtractorModel,
} from '$lib/services/isomorphic/dictionary/extractor';
import {
	DICTIONARY_EXTRACTOR_TIMEOUT_MS,
	resolveAndComplete,
} from '$lib/services/isomorphic/providers';
import {
	hasAppliedAutoRulesForRecording,
	recordAppliedAutoRules,
} from '$lib/stores/last-dictation.svelte';
import {
	ensureProvidersMigrated,
	providers,
} from '$lib/stores/providers.svelte';
import { settings } from '$lib/stores/settings.svelte';

const storage = services.dictionary;
const extractor = createExtractor(
	storage,
	async () => {
		const recordings = await services.db.recordings.getAll();
		if (recordings.error) throw recordings.error;
		return {
			recordings: recordings.data,
			async getRuns() {
				const runs = await services.db.runs.getAll();
				if (runs.error) throw runs.error;
				return runs.data;
			},
		};
	},
	async ({ settings: options, systemPrompt, userPrompt }) => {
		await ensureProvidersMigrated();
		const registry = providers.value;
		const preferredRef =
			registry.activeExtractorModel ?? registry.activePolishModel;

		if (preferredRef) {
			const response = await resolveAndComplete(
				registry,
				{
					mode: 'override',
					providerId: preferredRef.providerId,
					modelId: preferredRef.modelId,
				},
				{ systemPrompt, userPrompt },
				{
					timeoutMs: DICTIONARY_EXTRACTOR_TIMEOUT_MS,
					allowFallback: true,
				},
			);
			if (response.error) throw response.error;
			return response.data.text;
		}

		// Legacy fallback when no provider cards have been configured yet.
		const response = await services.completions.custom.complete({
			model: resolveExtractorModel(options.extractorModel, null),
			baseUrl:
				options.extractorBaseUrl.trim() ||
				settings.value['completion.custom.baseUrl'].trim(),
			apiKey: settings.value['apiKeys.custom'],
			systemPrompt,
			userPrompt,
		});
		if (response.error) throw response.error;
		return response.data;
	},
);

function refresh() {
	return queryClient.invalidateQueries({ queryKey: ['dictionary'] });
}

function mutation<T, U>(
	name: string,
	action: (input: T) => Promise<Result<U, Error>>,
) {
	return defineMutation({
		mutationKey: ['dictionary', name],
		mutationFn: async (input: T) => {
			const result = await action(input);
			await refresh();
			return result;
		},
	});
}

/**
 * Pure read-only preview of deterministic `autoApply` rules.
 * Never mutates `last-dictation` applied-rule state or dictionary hit counts.
 * Used by pause-time speculative polish to produce an identical `preFixed` string
 * without causing any side effects before the recording stops.
 */
export async function previewAutoApply(
	text: string,
	storeOverride?: DictionaryStore | null,
): Promise<string> {
	if (!text) return text;
	try {
		let store = storeOverride ?? storage.getCachedStore();
		if (!store) {
			const { data } = await storage.load();
			store = data ?? null;
		}
		if (!store) return text;
		return applyAutoApplyRules(text, store).text;
	} catch {
		return text;
	}
}

/**
 * Deterministic pre-LLM / pre-delivery `autoApply` pass (never mutates DB `recording.transcribedText`).
 * Uses synchronous in-memory cache when warm; falls back to `storage.load()` on cold boot.
 */
export async function applyAutoApplyForRecording(
	text: string,
	recordingId: string | null,
): Promise<string> {
	if (!text) return text;
	if (recordingId && hasAppliedAutoRulesForRecording(recordingId)) {
		return text;
	}
	try {
		let store = storage.getCachedStore();
		if (!store) {
			const { data } = await storage.load();
			store = data ?? null;
		}
		if (!store) return text;
		const { text: output, appliedRules } = applyAutoApplyRules(text, store);
		recordAppliedAutoRules(recordingId, appliedRules);
		return output;
	} catch {
		return text;
	}
}

export { finalizePendingEditObservation };

export const dictionary = {
	load: defineQuery({
		queryKey: ['dictionary', 'store'],
		queryFn: storage.load,
	}),
	loadExtractorState: defineQuery({
		queryKey: ['dictionary', 'state'],
		queryFn: storage.loadExtractorState,
	}),
	save: mutation('save', storage.save),
	saveExtractorState: mutation(
		'saveExtractorState',
		storage.saveExtractorState,
	),
	upsertEntry: mutation('upsertEntry', storage.upsertEntry),
	updateEntry: mutation('updateEntry', storage.updateEntry),
	deleteEntry: mutation('deleteEntry', storage.deleteEntry),
	toggleEntry: mutation('toggleEntry', storage.toggleEntry),
	togglePin: mutation('togglePin', storage.togglePin),
	unblockTerm: mutation('unblockTerm', storage.unblockTerm),
	unblockPair: mutation('unblockPair', storage.unblockPair),
	setAliasAutoApply: mutation('setAliasAutoApply', storage.setAliasAutoApply),
	disableEntryAutoApply: mutation(
		'disableEntryAutoApply',
		storage.disableEntryAutoApply,
	),
	learnFromAgent: mutation('learnFromAgent', storage.learnFromAgent),
	observeUserEdit: mutation('observeUserEdit', storage.observeUserEdit),
	learnManualPair: mutation('learnManualPair', storage.learnManualPair),
	revertLearningEvent: mutation(
		'revertLearningEvent',
		storage.revertLearningEvent,
	),
	updateSettings: mutation(
		'updateSettings',
		async (patch: Parameters<typeof storage.updateSettings>[0]) => {
			const result = await storage.updateSettings(patch);
			if (!result.error) {
				const latest = storage.getCachedStore();
				void syncLexiconConfig(latest?.settings ?? patch);
			}
			scheduleIdleCheck();
			return result;
		},
	),
	recordHits: mutation('recordHits', storage.recordHits),
	extractFromHistory: mutation(
		'extractFromHistory',
		(options: ExtractOptions) => extractor.extractFromHistory(options),
	),
	consolidateDictionary: mutation('consolidateDictionary', (_input: void) =>
		extractor.consolidateDictionary(),
	),
};

// Re-arm after a recording, settings change or full batch. No periodic history scans.
let idle = false;
let pipelines = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
function scheduleIdleCheck() {
	clearTimeout(timer);
	const current = ++generation;
	if (!idle || pipelines) return;
	const stillIdle = () => current === generation && idle && !pipelines;
	timer = setTimeout(async () => {
		if (!stillIdle()) return;
		if (extractor.busy) return scheduleIdleCheck();
		const result = await extractor.extractFromHistory(
			{ mode: 'incremental' },
			stillIdle,
		);
		if (result.error || result.data.scannedCount) await refresh();
		if (result.error) console.warn('Background dictionary extraction failed.');
		if (stillIdle() && result.data?.scannedCount === 100) scheduleIdleCheck();
	}, 30_000);
}

export function setDictionaryIdle(value: boolean) {
	idle = value;
	scheduleIdleCheck();
}

export function trackRecordingPipeline<T>(pipeline: Promise<T>) {
	pipelines++;
	scheduleIdleCheck();
	return pipeline.finally(() => {
		pipelines--;
		scheduleIdleCheck();
	});
}
