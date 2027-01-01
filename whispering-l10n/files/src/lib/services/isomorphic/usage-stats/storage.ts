import { Err, tryAsync, trySync } from 'wellcrafted/result';
import type { Recording } from '../db/models';
import type { StorageAdapter } from '../dictionary/storage';
import {
	defaultUsageStatsStore,
	MAX_DAILY_RETENTION_DAYS,
	MAX_RECORDED_IDS,
	UsageStatsStore,
	type UsageStatsSnapshot,
} from './schema';
import { countDictationWords, toLocalDateKey } from './word-count';

const STORE_FILE = 'usage-stats.json';
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type UsageStatsHistoryRun =
	| {
			recordingId: string | null;
			status: 'completed';
			startedAt: string;
			completedAt: string | null;
			output: string;
	  }
	| {
			recordingId: string | null;
			status: 'running' | 'failed';
			startedAt: string;
			completedAt: string | null;
	  };

export type UsageStatsHistorySource = {
	recordings: readonly Pick<
		Recording,
		'id' | 'timestamp' | 'createdAt' | 'transcribedText' | 'transcriptionStatus'
	>[];
	runs?: readonly UsageStatsHistoryRun[];
};

export type RecordDictationInput = {
	recordingId: string;
	text: string;
	timestamp?: Date | string | number;
};

function asError(cause: unknown) {
	return Err(cause instanceof Error ? cause : new Error(String(cause)));
}

function pruneDailyBuckets(
	daily: Record<string, { count: number; words: number }>,
	referenceNow: Date = new Date(),
): Record<string, { count: number; words: number }> {
	const cutoff = new Date(
		referenceNow.getFullYear(),
		referenceNow.getMonth(),
		referenceNow.getDate() - (MAX_DAILY_RETENTION_DAYS - 1),
	);
	const cutoffKey = toLocalDateKey(cutoff);
	const pruned: Record<string, { count: number; words: number }> = {};
	for (const [dateKey, bucket] of Object.entries(daily)) {
		if (!DATE_KEY_RE.test(dateKey)) continue;
		if (dateKey < cutoffKey) continue;
		if (bucket.count <= 0 && bucket.words <= 0) continue;
		pruned[dateKey] = {
			count: Math.max(0, Math.trunc(bucket.count)),
			words: Math.max(0, Math.trunc(bucket.words)),
		};
	}
	return pruned;
}

function canonicalStore(
	input: unknown,
	referenceNow: Date = new Date(),
): UsageStatsStore {
	const store = UsageStatsStore.assert(input);
	const seenIds = new Set<string>();
	const dedupedIds: string[] = [];
	for (const id of store.recordedIds) {
		if (!id || seenIds.has(id)) continue;
		seenIds.add(id);
		dedupedIds.push(id);
	}
	return {
		version: 1,
		seededFromHistory: store.seededFromHistory,
		totalWords: Math.max(0, Math.trunc(store.totalWords)),
		totalDictations: Math.max(0, Math.trunc(store.totalDictations)),
		daily: pruneDailyBuckets(store.daily, referenceNow),
		recordedIds: dedupedIds.slice(-MAX_RECORDED_IDS),
		updatedAt: store.updatedAt,
	};
}

export function selectUsageStatsSnapshot(
	store: UsageStatsStore | null | undefined,
	todayDateKey: string = toLocalDateKey(),
): UsageStatsSnapshot {
	if (!store) {
		return {
			totalWords: 0,
			totalDictations: 0,
			todayDateKey,
			todayWords: 0,
			todayDictations: 0,
		};
	}
	const today = store.daily[todayDateKey];
	return {
		totalWords: store.totalWords,
		totalDictations: store.totalDictations,
		todayDateKey,
		todayWords: today?.words ?? 0,
		todayDictations: today?.count ?? 0,
	};
}

export function createUsageStatsService(
	storage: StorageAdapter,
	nowFn: () => Date = () => new Date(),
) {
	let tail = Promise.resolve();

	function serial<T>(operation: () => Promise<T>) {
		const result = tail.then(() =>
			tryAsync({ try: operation, catch: asError }),
		);
		tail = result.then(() => undefined);
		return result;
	}

	async function readStore(): Promise<UsageStatsStore> {
		const text = await storage.read(STORE_FILE);
		if (text === null) return defaultUsageStatsStore();
		const parsed = trySync({
			try: () => canonicalStore(JSON.parse(text), nowFn()),
			catch: asError,
		});
		if (!parsed.error) return parsed.data;
		console.warn(`Invalid ${STORE_FILE}. Saving a recovery copy.`);
		await storage.write(`${STORE_FILE}.${Date.now()}.corrupt`, text);
		const fallback = defaultUsageStatsStore();
		await storage.write(STORE_FILE, JSON.stringify(fallback, null, 2));
		return fallback;
	}

	async function writeStore(store: UsageStatsStore): Promise<UsageStatsStore> {
		const now = nowFn();
		const canonical = canonicalStore(
			{
				...store,
				updatedAt: now.toISOString(),
			},
			now,
		);
		await storage.write(STORE_FILE, JSON.stringify(canonical, null, 2));
		return canonical;
	}

	return {
		load: () => serial(() => readStore()),

		recordDictation: (input: RecordDictationInput) =>
			serial(async () => {
				const store = await readStore();
				const recordingId = input.recordingId.trim();
				if (!recordingId) return store;
				if (store.recordedIds.includes(recordingId)) return store;

				const words = countDictationWords(input.text);
				if (words <= 0) return store;

				const dateKey = toLocalDateKey(input.timestamp ?? nowFn());
				const bucket = store.daily[dateKey] ?? { count: 0, words: 0 };

				store.totalWords += words;
				store.totalDictations += 1;
				store.daily[dateKey] = {
					count: bucket.count + 1,
					words: bucket.words + words,
				};
				store.recordedIds.push(recordingId);

				return writeStore(store);
			}),

		seedFromHistoryIfNeeded: (
			loadHistory: () => Promise<UsageStatsHistorySource>,
		) =>
			serial(async () => {
				const store = await readStore();
				if (store.seededFromHistory) return store;

				const history = await loadHistory();
				const completedOutputByRecordingId = new Map<
					string,
					{ output: string; sortKey: string }
				>();

				for (const run of history.runs ?? []) {
					if (
						run.status !== 'completed' ||
						!run.recordingId ||
						!run.output.trim()
					) {
						continue;
					}
					const sortKey = run.completedAt ?? run.startedAt ?? '';
					const existing = completedOutputByRecordingId.get(run.recordingId);
					if (!existing || sortKey >= existing.sortKey) {
						completedOutputByRecordingId.set(run.recordingId, {
							output: run.output,
							sortKey,
						});
					}
				}

				const alreadyCounted = new Set(store.recordedIds);
				const orderedRecordings = [...history.recordings].sort((a, b) => {
					const aKey = a.timestamp || a.createdAt || '';
					const bKey = b.timestamp || b.createdAt || '';
					return aKey.localeCompare(bKey);
				});

				for (const rec of orderedRecordings) {
					if (!rec.id || alreadyCounted.has(rec.id)) continue;
					if (rec.transcriptionStatus === 'TRANSCRIBING') continue;

					const delivered =
						completedOutputByRecordingId.get(rec.id)?.output ?? '';
					const effectiveText = delivered.trim()
						? delivered
						: (rec.transcribedText ?? '');
					const words = countDictationWords(effectiveText);
					if (words <= 0) continue;

					const dateKey = toLocalDateKey(
						rec.timestamp || rec.createdAt || nowFn(),
					);
					const bucket = store.daily[dateKey] ?? { count: 0, words: 0 };

					store.totalWords += words;
					store.totalDictations += 1;
					store.daily[dateKey] = {
						count: bucket.count + 1,
						words: bucket.words + words,
					};
					alreadyCounted.add(rec.id);
					store.recordedIds.push(rec.id);
				}

				store.seededFromHistory = true;
				return writeStore(store);
			}),
	};
}

export type UsageStatsService = ReturnType<typeof createUsageStatsService>;
