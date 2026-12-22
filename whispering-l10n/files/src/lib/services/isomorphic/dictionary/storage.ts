import { Err, tryAsync, trySync } from 'wellcrafted/result';
import { containsTerm } from './matching';
import {
	cleanAliases,
	defaultState,
	defaultStore,
	DictionaryStore,
	type DictionarySettings,
	type EntryFields,
	ExtractorState,
	type HotwordEntry,
	newEntry,
	normalize,
} from './schema';

export type StorageAdapter = {
	read(name: string): Promise<string | null>;
	write(name: string, contents: string): Promise<void>;
};

type DictionaryFiles = {
	exists(path: string): Promise<boolean>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
	readTextFile(path: string): Promise<string>;
	writeTextFile(path: string, contents: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
};

export function fileStorage(
	getDirectory: () => Promise<string>,
	fs: DictionaryFiles,
	join: (directory: string, name: string) => Promise<string> | string = (
		directory,
		name,
	) => `${directory}/${name}`,
): StorageAdapter {
	return {
		async read(name) {
			const path = await join(await getDirectory(), name);
			return (await fs.exists(path)) ? fs.readTextFile(path) : null;
		},
		async write(name, contents) {
			const directory = await getDirectory();
			await fs.mkdir(directory, { recursive: true });
			const path = await join(directory, name);
			await fs.writeTextFile(`${path}.tmp`, contents);
			await fs.rename(`${path}.tmp`, path);
		},
	};
}

const STORE = 'hotwords.json';
const STATE = 'extractor-state.json';

function canonicalStore(input: unknown) {
	const store = DictionaryStore.assert(input);
	store.blocklist = [
		...new Set(store.blocklist.map(normalize).filter(Boolean)),
	];
	const terms = new Map<string, HotwordEntry>();
	for (const entry of store.entries) {
		entry.term = entry.term.trim();
		if (!entry.term) throw new Error('Enter a term.');
		entry.aliases = cleanAliases(entry.term, entry.aliases);
		const key = normalize(entry.term);
		const existing = terms.get(key);
		if (!existing) terms.set(key, entry);
		else {
			const priority = (e: HotwordEntry) =>
				Number(e.userEdited) + 2 * Number(e.source === 'manual');
			const [keep, other] =
				priority(entry) > priority(existing)
					? [entry, existing]
					: [existing, entry];
			keep.aliases = cleanAliases(keep.term, [
				...keep.aliases,
				...other.aliases,
			]);
			keep.hitCount += other.hitCount;
			terms.set(key, keep);
		}
	}
	store.entries = Array.from(terms.values());
	return store;
}

function asError(cause: unknown) {
	return Err(cause instanceof Error ? cause : new Error(String(cause)));
}

export function createDictionary(storage: StorageAdapter) {
	// Only local I/O holds this queue. A slow completion must never block a paste or an edit.
	let tail = Promise.resolve();
	function serial<T>(operation: () => Promise<T>) {
		const result = tail.then(() =>
			tryAsync({ try: operation, catch: asError }),
		);
		tail = result.then(() => undefined);
		return result;
	}

	async function read<T>(
		name: string,
		validate: (value: unknown) => T,
		defaults: () => T,
	) {
		const text = await storage.read(name);
		if (text === null) return defaults();
		const result = trySync({
			try: () => validate(JSON.parse(text)),
			catch: asError,
		});
		if (!result.error) return result.data;
		console.warn(`Invalid ${name}. Saving a recovery copy.`);
		await storage.write(`${name}.${Date.now()}.corrupt`, text);
		const fallback = defaults();
		await storage.write(name, JSON.stringify(fallback));
		return fallback;
	}
	const readStore = () => read(STORE, canonicalStore, defaultStore);
	const readState = () =>
		read(STATE, (value) => ExtractorState.assert(value), defaultState);
	async function writeStore(store: DictionaryStore) {
		store.updatedAt = new Date().toISOString();
		await storage.write(STORE, JSON.stringify(canonicalStore(store), null, 2));
	}
	async function writeState(state: ExtractorState) {
		state.processedRecordingIds = state.processedRecordingIds.slice(-500);
		await storage.write(
			STATE,
			JSON.stringify(ExtractorState.assert(state), null, 2),
		);
	}
	function changeStore<T>(edit: (store: DictionaryStore) => T) {
		return serial(async () => {
			const store = await readStore();
			const result = edit(store);
			await writeStore(store);
			return result;
		});
	}
	function changeState(edit: (state: ExtractorState) => void) {
		return serial(async () => {
			const state = await readState();
			edit(state);
			await writeState(state);
		});
	}
	function unblock(store: DictionaryStore, term: string) {
		const key = normalize(term);
		store.blocklist = store.blocklist.filter((item) => item !== key);
	}
	function editEntry(
		store: DictionaryStore,
		id: string,
		patch: Partial<EntryFields>,
	) {
		const entry = store.entries.find((e) => e.id === id);
		if (!entry) throw new Error('Term no longer exists.');
		if (patch.term !== undefined) {
			const key = normalize(patch.term);
			if (store.entries.some((e) => e.id !== id && normalize(e.term) === key))
				throw new Error('This term already exists.');
			unblock(store, patch.term);
		}
		Object.assign(entry, patch, {
			userEdited: true,
			staleCandidate: false,
			updatedAt: new Date().toISOString(),
		});
		return entry;
	}
	function toggle(id: string, key: 'pinned' | 'enabled') {
		return changeStore((store) =>
			editEntry(store, id, {
				[key]: !store.entries.find((e) => e.id === id)?.[key],
			}),
		);
	}
	return {
		load: () => serial(readStore),
		save: (store: DictionaryStore) =>
			serial(() => writeStore(structuredClone(store))),
		loadExtractorState: () => serial(readState),
		saveExtractorState: (state: ExtractorState) =>
			serial(() => writeState(structuredClone(state))),
		changeStore,
		changeState,
		upsertEntry: ({
			allowUpdate = true,
			...fields
		}: Partial<EntryFields> & { term: string; allowUpdate?: boolean }) =>
			changeStore((store) => {
				const key = normalize(fields.term);
				const existing = store.entries.find((e) => normalize(e.term) === key);
				if (existing && !allowUpdate)
					throw new Error('This term already exists.');
				unblock(store, fields.term);
				if (!existing) {
					const entry = newEntry(fields);
					store.entries.push(entry);
					return entry;
				}
				// Upserts supplement a match. Replacements require an explicit edit by ID.
				const patch: Partial<EntryFields> = {};
				const aliases = cleanAliases(existing.term, [
					...existing.aliases,
					...(fields.aliases ?? []),
				]);
				if (aliases.length > existing.aliases.length) patch.aliases = aliases;
				if (!existing.note.trim() && fields.note?.trim())
					patch.note = fields.note.trim();
				if (
					existing.category === 'general' &&
					fields.category &&
					fields.category !== 'general'
				)
					patch.category = fields.category;
				return Object.keys(patch).length
					? editEntry(store, existing.id, patch)
					: existing;
			}),
		updateEntry: ({ id, ...patch }: Partial<EntryFields> & { id: string }) =>
			changeStore((store) => editEntry(store, id, patch)),
		toggleEntry: (id: string) => toggle(id, 'enabled'),
		togglePin: (id: string) => toggle(id, 'pinned'),
		deleteEntry: ({ id, block = true }: { id: string; block?: boolean }) =>
			changeStore((store) => {
				const entry = store.entries.find((e) => e.id === id);
				if (block && entry?.source === 'auto')
					store.blocklist.push(normalize(entry.term));
				store.entries = store.entries.filter((e) => e.id !== id);
			}),
		unblockTerm: (term: string) => changeStore((store) => unblock(store, term)),
		updateSettings: (patch: Partial<DictionarySettings>) =>
			changeStore((store) => {
				Object.assign(store.settings, patch);
			}),
		recordHits: ({
			injectedEntryIds,
			finalOutput,
		}: {
			injectedEntryIds: string[];
			finalOutput: string;
		}) =>
			serial(async () => {
				const store = await readStore();
				const ids = new Set(injectedEntryIds);
				const output = normalize(finalOutput);
				const now = new Date().toISOString();
				let count = 0;
				for (const entry of store.entries) {
					if (
						!ids.has(entry.id) ||
						!containsTerm(output, normalize(entry.term))
					)
						continue;
					entry.hitCount++;
					entry.lastSeenAt = entry.updatedAt = now;
					entry.staleCandidate = false;
					count++;
				}
				if (count) await writeStore(store);
				return count;
			}),
	};
}

export type DictionaryService = ReturnType<typeof createDictionary>;
