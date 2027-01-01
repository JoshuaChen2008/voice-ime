import { type } from 'arktype';

export const MAX_RECORDED_IDS = 500;
export const MAX_DAILY_RETENTION_DAYS = 90;

export const DailyUsageBucket = type({
	count: 'number.integer >= 0',
	words: 'number.integer >= 0',
});
export type DailyUsageBucket = typeof DailyUsageBucket.infer;

export const UsageStatsStore = type({
	version: '1',
	seededFromHistory: 'boolean',
	totalWords: 'number.integer >= 0',
	totalDictations: 'number.integer >= 0',
	daily: type.Record('string', DailyUsageBucket),
	recordedIds: 'string[]',
	updatedAt: 'string',
});
export type UsageStatsStore = typeof UsageStatsStore.infer;

export type UsageStatsSnapshot = {
	totalWords: number;
	totalDictations: number;
	todayDateKey: string;
	todayWords: number;
	todayDictations: number;
};

export function defaultUsageStatsStore(): UsageStatsStore {
	return {
		version: 1,
		seededFromHistory: false,
		totalWords: 0,
		totalDictations: 0,
		daily: {},
		recordedIds: [],
		updatedAt: new Date(0).toISOString(),
	};
}
