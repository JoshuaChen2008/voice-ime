import { join } from '@tauri-apps/api/path';
import * as fs from '@tauri-apps/plugin-fs';
import { PATHS } from '$lib/constants/paths';
import { fileStorage } from '../dictionary/storage';
import { createUsageStatsService } from './storage';

export * from './schema';
export * from './storage';
export * from './word-count';

export const UsageStatsServiceLive = createUsageStatsService(
	typeof window !== 'undefined' && window.__TAURI_INTERNALS__
		? fileStorage(PATHS.DB.ROOT, fs, join)
		: {
				async read(name) {
					if (typeof localStorage === 'undefined') return null;
					return localStorage.getItem(`whispering.usage-stats.${name}`);
				},
				async write(name, value) {
					if (typeof localStorage === 'undefined') return;
					localStorage.setItem(`whispering.usage-stats.${name}`, value);
				},
			},
);
