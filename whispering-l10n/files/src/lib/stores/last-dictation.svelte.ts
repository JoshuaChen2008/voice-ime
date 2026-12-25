import type { AppliedAutoRule } from '$lib/services/isomorphic/dictionary/autoApply';

export type LastDictationSnapshot = {
	rawText: string;
	deliveredText: string;
	targetProcessName: string | null;
	recordingId: string | null;
	appliedAutoRules: AppliedAutoRule[];
	timestamp: number;
};

type CachedAutoRulesEntry = {
	rules: AppliedAutoRule[];
	createdAt: number;
};

const AUTO_RULES_TTL_MS = 120_000;
const AUTO_RULES_MAX_ENTRIES = 16;

const appliedAutoRulesMap = new Map<string, CachedAutoRulesEntry>();

function pruneAutoRules(now = Date.now()) {
	for (const [id, item] of appliedAutoRulesMap) {
		if (now - item.createdAt > AUTO_RULES_TTL_MS) {
			appliedAutoRulesMap.delete(id);
		}
	}
	while (appliedAutoRulesMap.size > AUTO_RULES_MAX_ENTRIES) {
		const oldest = appliedAutoRulesMap.keys().next().value;
		if (oldest === undefined) break;
		appliedAutoRulesMap.delete(oldest);
	}
}

export function recordAppliedAutoRules(
	recordingId: string | null | undefined,
	rules: readonly AppliedAutoRule[],
): void {
	if (!recordingId) return;
	const now = Date.now();
	pruneAutoRules(now);
	appliedAutoRulesMap.set(recordingId, {
		rules: [...rules],
		createdAt: now,
	});
}

export function hasAppliedAutoRulesForRecording(
	recordingId: string | null | undefined,
): boolean {
	if (!recordingId) return false;
	pruneAutoRules();
	return appliedAutoRulesMap.has(recordingId);
}

export function peekAppliedAutoRules(
	recordingId: string | null | undefined,
): AppliedAutoRule[] {
	if (!recordingId) return [];
	pruneAutoRules();
	return appliedAutoRulesMap.get(recordingId)?.rules ?? [];
}

export const lastDictation = (() => {
	let snapshot = $state<LastDictationSnapshot | null>(null);
	let quickCorrectOpen = $state(false);

	return {
		get current() {
			return snapshot;
		},
		get quickCorrectOpen() {
			return quickCorrectOpen;
		},
		set quickCorrectOpen(value: boolean) {
			quickCorrectOpen = value;
		},
		record(input: {
			rawText: string;
			deliveredText: string;
			targetProcessName?: string | null;
			recordingId?: string | null;
			appliedAutoRules?: readonly AppliedAutoRule[];
		}) {
			if (!input.deliveredText.trim()) return;
			const rules = input.appliedAutoRules
				? [...input.appliedAutoRules]
				: peekAppliedAutoRules(input.recordingId);
			snapshot = {
				rawText: input.rawText,
				deliveredText: input.deliveredText,
				targetProcessName: input.targetProcessName ?? null,
				recordingId: input.recordingId ?? null,
				appliedAutoRules: rules,
				timestamp: Date.now(),
			};
		},
		openQuickCorrect() {
			quickCorrectOpen = true;
		},
		closeQuickCorrect() {
			quickCorrectOpen = false;
		},
	};
})();
