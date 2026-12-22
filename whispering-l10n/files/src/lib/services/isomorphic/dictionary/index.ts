import { join } from '@tauri-apps/api/path';
import * as fs from '@tauri-apps/plugin-fs';
import { PATHS } from '$lib/constants/paths';
import { createDictionary, fileStorage } from './storage';

export const DictionaryServiceLive = createDictionary(
	window.__TAURI_INTERNALS__
		? fileStorage(PATHS.DB.DICTIONARY, fs, join)
		: {
				async read(name) {
					return localStorage.getItem(`whispering.dictionary.${name}`);
				},
				async write(name, value) {
					localStorage.setItem(`whispering.dictionary.${name}`, value);
				},
			},
);
