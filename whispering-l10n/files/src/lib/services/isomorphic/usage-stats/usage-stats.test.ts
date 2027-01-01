import { expect, test } from 'bun:test';
import { translateText } from '../../../i18n/zh-cn';
import type { StorageAdapter } from '../dictionary/storage';
import {
	createUsageStatsService,
	selectUsageStatsSnapshot,
	type UsageStatsHistorySource,
} from './storage';
import { countDictationWords, toLocalDateKey } from './word-count';

function createMemoryAdapter() {
	const files = new Map<string, string>();
	const adapter: StorageAdapter = {
		async read(name) {
			return files.get(name) ?? null;
		},
		async write(name, contents) {
			files.set(name, contents);
		},
	};
	return { files, adapter };
}

test('countDictationWords handles Chinese, English, mixed, versions, and punctuation', () => {
	expect(countDictationWords('')).toBe(0);
	expect(countDictationWords('   ，。！？... \n\t ')).toBe(0);
	expect(countDictationWords('你好世界')).toBe(4);
	expect(countDictationWords('hello, world!')).toBe(2);
	expect(countDictationWords('帮我跑一下 Qwen3-ASR 测试')).toBe(8);
	expect(countDictationWords('DeepSeek模型v2.0测试')).toBe(6);
	expect(countDictationWords("don't stop at v0.1.0!")).toBe(4);
	expect(countDictationWords('hello.你好')).toBe(3);
	expect(countDictationWords('こんにちは世界')).toBe(7);
});

test('toLocalDateKey uses local calendar date', () => {
	const localMorning = new Date(2027, 0, 1, 0, 15, 0);
	const localLateNight = new Date(2027, 0, 1, 23, 59, 59);
	expect(toLocalDateKey(localMorning)).toBe('2027-01-01');
	expect(toLocalDateKey(localLateNight)).toBe('2027-01-01');
});

test('recordDictation persists totals, deduplicates by recordingId, and ignores empty text', async () => {
	const fixedNow = new Date(2027, 0, 1, 15, 0, 0);
	const { adapter } = createMemoryAdapter();
	const service = createUsageStatsService(adapter, () => fixedNow);

	const r1 = await service.recordDictation({
		recordingId: 'rec-1',
		text: '你好 DeepSeek！',
		timestamp: fixedNow,
	});
	expect(r1.error).toBeNull();
	expect(r1.data?.totalWords).toBe(3);
	expect(r1.data?.totalDictations).toBe(1);

	// Duplicate recordingId must be a no-op
	const rDup = await service.recordDictation({
		recordingId: 'rec-1',
		text: '你好 DeepSeek！',
		timestamp: fixedNow,
	});
	expect(rDup.error).toBeNull();
	expect(rDup.data?.totalWords).toBe(3);
	expect(rDup.data?.totalDictations).toBe(1);

	// Punctuation-only text must not increment counts
	const rEmpty = await service.recordDictation({
		recordingId: 'rec-empty',
		text: '  。，！ ',
		timestamp: fixedNow,
	});
	expect(rEmpty.error).toBeNull();
	expect(rEmpty.data?.totalWords).toBe(3);
	expect(rEmpty.data?.totalDictations).toBe(1);

	// Reload through a fresh service instance on the same storage
	const reloaded = await createUsageStatsService(adapter, () => fixedNow).load();
	expect(reloaded.error).toBeNull();
	const snapshot = selectUsageStatsSnapshot(reloaded.data, '2027-01-01');
	expect(snapshot).toEqual({
		totalWords: 3,
		totalDictations: 1,
		todayDateKey: '2027-01-01',
		todayWords: 3,
		todayDictations: 1,
	});

	// Next day rolls today's counters to 0 while preserving lifetime totals
	const nextDaySnapshot = selectUsageStatsSnapshot(reloaded.data, '2027-01-02');
	expect(nextDaySnapshot.totalWords).toBe(3);
	expect(nextDaySnapshot.totalDictations).toBe(1);
	expect(nextDaySnapshot.todayWords).toBe(0);
	expect(nextDaySnapshot.todayDictations).toBe(0);
});

test('seedFromHistoryIfNeeded backfills once, prefers polished output, and avoids double-counting', async () => {
	const fixedNow = new Date(2027, 0, 1, 15, 0, 0);
	const { adapter } = createMemoryAdapter();
	const service = createUsageStatsService(adapter, () => fixedNow);

	// Simulate a live dictation completing before initial Home mount seeds history
	await service.recordDictation({
		recordingId: 'live-1',
		text: '实时听写',
		timestamp: new Date(2027, 0, 1, 14, 0, 0),
	});

	let loadCalls = 0;
	const loadHistory = async (): Promise<UsageStatsHistorySource> => {
		loadCalls += 1;
		return {
			recordings: [
				{
					id: 'old-1',
					timestamp: new Date(2026, 11, 30, 10, 0, 0).toISOString(),
					createdAt: new Date(2026, 11, 30, 10, 0, 0).toISOString(),
					transcribedText: '原始文本很长很长',
					transcriptionStatus: 'DONE',
				},
				{
					id: 'old-2',
					timestamp: new Date(2027, 0, 1, 9, 0, 0).toISOString(),
					createdAt: new Date(2027, 0, 1, 9, 0, 0).toISOString(),
					transcribedText: '今天第一条',
					transcriptionStatus: 'DONE',
				},
				{
					id: 'live-1',
					timestamp: new Date(2027, 0, 1, 14, 0, 0).toISOString(),
					createdAt: new Date(2027, 0, 1, 14, 0, 0).toISOString(),
					transcribedText: '实时听写',
					transcriptionStatus: 'DONE',
				},
				{
					id: 'in-flight',
					timestamp: new Date(2027, 0, 1, 14, 59, 0).toISOString(),
					createdAt: new Date(2027, 0, 1, 14, 59, 0).toISOString(),
					transcribedText: '正在转写',
					transcriptionStatus: 'TRANSCRIBING',
				},
			],
			runs: [
				{
					recordingId: 'old-1',
					status: 'completed',
					startedAt: '2026-12-30T02:00:01.000Z',
					completedAt: '2026-12-30T02:00:02.000Z',
					output: '润色稿',
				},
			],
		};
	};

	const seeded = await service.seedFromHistoryIfNeeded(loadHistory);
	expect(seeded.error).toBeNull();
	expect(loadCalls).toBe(1);
	// live-1 (4) + old-1 polished (3) + old-2 (5) = 12 words, 3 dictations
	expect(seeded.data?.totalWords).toBe(12);
	expect(seeded.data?.totalDictations).toBe(3);
	expect(seeded.data?.daily['2027-01-01']).toEqual({ count: 2, words: 9 });
	expect(seeded.data?.daily['2026-12-30']).toEqual({ count: 1, words: 3 });

	// Second call is a no-op (even if history shrinks later due to retention limits)
	const secondSeed = await service.seedFromHistoryIfNeeded(loadHistory);
	expect(secondSeed.error).toBeNull();
	expect(loadCalls).toBe(1);
	expect(secondSeed.data?.totalWords).toBe(12);
});

test('prunes daily buckets older than 90 days without reducing lifetime totals', async () => {
	const fixedNow = new Date(2027, 0, 1, 12, 0, 0);
	const { adapter } = createMemoryAdapter();
	const service = createUsageStatsService(adapter, () => fixedNow);

	await service.recordDictation({
		recordingId: 'ancient',
		text: '一百天之前的旧录音',
		timestamp: new Date(2026, 7, 1, 10, 0, 0),
	});
	const res = await service.recordDictation({
		recordingId: 'recent',
		text: '今天',
		timestamp: fixedNow,
	});
	expect(res.error).toBeNull();
	expect(res.data?.totalWords).toBe(11);
	expect(res.data?.totalDictations).toBe(2);
	expect(res.data?.daily['2026-08-01']).toBeUndefined();
	expect(res.data?.daily['2027-01-01']).toEqual({ count: 1, words: 2 });
});

test('serializes concurrent recordDictation writes without losing counts', async () => {
	const fixedNow = new Date(2027, 0, 1, 12, 0, 0);
	const { adapter } = createMemoryAdapter();
	const service = createUsageStatsService(adapter, () => fixedNow);

	await Promise.all(
		Array.from({ length: 10 }, (_, idx) =>
			service.recordDictation({
				recordingId: `batch-${idx}`,
				text: '测试两词',
				timestamp: fixedNow,
			}),
		),
	);

	const loaded = await service.load();
	expect(loaded.error).toBeNull();
	expect(loaded.data?.totalDictations).toBe(10);
	expect(loaded.data?.totalWords).toBe(40);
});

test('recovers cleanly from corrupt usage-stats.json', async () => {
	const { files, adapter } = createMemoryAdapter();
	files.set('usage-stats.json', '{not valid json');
	const service = createUsageStatsService(adapter);
	const loaded = await service.load();
	expect(loaded.error).toBeNull();
	expect(loaded.data?.totalWords).toBe(0);
	expect(
		Array.from(files.keys()).some((k) => k.startsWith('usage-stats.json.')),
	).toBe(true);
});

test('zh-cn translations cover Home usage stats labels and patterns', () => {
	expect(translateText('Total words')).toBe('累计使用词数');
	expect(translateText("Today's words")).toBe('今日词数');
	expect(translateText("Today's dictations")).toBe('今日使用次数');
	expect(translateText('words')).toBe('词');
	expect(translateText('times')).toBe('次');
	expect(translateText('1,248 total dictations')).toBe('共 1,248 次');
	expect(translateText('37 dictations today')).toBe('今日 37 次');
	expect(translateText('2,840 words today')).toBe('今日 2,840 词');
	expect(translateText("Click to switch to today's usage count")).toBe(
		'点击切换为今日使用次数',
	);
	expect(translateText("Click to switch to today's words")).toBe(
		'点击切换为今日词数',
	);
});
