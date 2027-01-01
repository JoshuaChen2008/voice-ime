import { defineMutation, defineQuery, queryClient } from '$lib/query/client';
import { services } from '$lib/services';
import type {
	RecordDictationInput,
	UsageStatsHistorySource,
} from '$lib/services/isomorphic/usage-stats';

const USAGE_STATS_QUERY_KEY = ['usageStats', 'store'] as const;

async function loadExistingHistory(): Promise<UsageStatsHistorySource> {
	const recordingsResult = await services.db.recordings.getAll();
	if (recordingsResult.error) throw recordingsResult.error;
	const runsResult = await services.db.runs.getAll();
	return {
		recordings: recordingsResult.data,
		runs: runsResult.error ? [] : runsResult.data,
	};
}

export const usageStats = {
	load: defineQuery({
		queryKey: USAGE_STATS_QUERY_KEY,
		queryFn: () =>
			services.usageStats.seedFromHistoryIfNeeded(loadExistingHistory),
	}),

	recordDictation: defineMutation({
		mutationKey: ['usageStats', 'recordDictation'] as const,
		mutationFn: async (input: RecordDictationInput) => {
			const result = await services.usageStats.recordDictation(input);
			if (!result.error) {
				if (result.data.seededFromHistory) {
					queryClient.setQueryData(USAGE_STATS_QUERY_KEY, result.data);
				} else {
					void queryClient.invalidateQueries({
						queryKey: USAGE_STATS_QUERY_KEY,
					});
				}
			}
			return result;
		},
	}),
};
