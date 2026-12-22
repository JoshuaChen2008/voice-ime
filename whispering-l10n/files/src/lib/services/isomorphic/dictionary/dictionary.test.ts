import { expect, test } from 'bun:test';
import {
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { existsSync, type PathLike } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import type { Result } from 'wellcrafted/result';
import { translateText } from '../../../i18n/zh-cn';
import { createDictionary, fileStorage, type StorageAdapter } from './storage';
import {
	createExtractor,
	DEFAULT_EXTRACTOR_MODEL,
	resolveExtractorModel,
	type History,
} from './extractor';
import { createHotwordSession } from './prompt';
import { buildHotwordPromptContext, selectAsrVocabulary } from './recall';
import { defaultStore, newEntry, type DictionaryStore } from './schema';
import { pinyin, fuzzySyllable } from './pinyin';

function unwrap<T>(result: Result<T, Error>) {
	if (result.error) throw result.error;
	return result.data;
}

function memory() {
	const files = new Map<string, string>();
	const adapter: StorageAdapter = {
		async read(key) {
			return files.get(key) ?? null;
		},
		async write(key, text) {
			files.set(key, text);
		},
	};
	return { files, dictionary: createDictionary(adapter) };
}

const candidate = (
	term: string,
	confidence = 0.92,
	aliases: string[] = [],
) => ({
	term,
	confidence,
	aliases,
	evidenceCount: 2,
	category: 'product',
});

function history(count = 1): History {
	return {
		recordings: Array.from({ length: count }, (_, i) => ({
			id: String(i),
			timestamp: new Date(1_700_000_000_000 + i).toISOString(),
			transcriptionStatus: 'DONE' as const,
			transcribedText: `raw ${i}`,
		})).reverse(),
		getRuns: async () => [
			{
				recordingId: '0',
				status: 'completed',
				completedAt: '2026-03-01',
				output: 'Whispering',
			},
			{
				recordingId: '0',
				status: 'completed',
				completedAt: '2026-02-01',
				output: 'old',
			},
			{ recordingId: '0', status: 'failed', completedAt: '2026-04-01' },
		],
	};
}

const incremental = { mode: 'incremental' } as const;

test('history → dictionary → post-processing → hits, with protected edits during the next request', async () => {
	const { dictionary } = memory();
	let request = 0;
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async ({ userPrompt }) => {
			expect(JSON.parse(userPrompt).pairs).toEqual([
				{ raw: 'raw 0', polished: 'Whispering' },
			]);
			if (request++ === 0)
				return (
					'```json\n' +
					JSON.stringify({
						terms: [
							candidate('Whispering', 0.8, [
								'威斯普林',
								' WHISPERING ',
								'威斯普林',
							]),
							candidate('Cohere', 0.55),
							candidate('DeepSeek', 0.79),
							candidate('discard', 0.54),
							{},
							null,
							{ term: 'bad', confidence: 2 },
						],
					}) +
					'\n```'
				);
			const { entries } = unwrap(await dictionary.load());
			unwrap(
				await dictionary.updateEntry({
					id: entries[0]!.id,
					term: 'WHISPERING',
					enabled: false,
					pinned: true,
					note: 'keep',
				}),
			);
			unwrap(await dictionary.deleteEntry({ id: entries[1]!.id }));
			return JSON.stringify({
				terms: [
					candidate('whispering', 0.99, ['cohere', 'new']),
					candidate('COHERE'),
				],
			});
		},
	);
	const summary = unwrap(await extractor.extractFromHistory(incremental));
	expect(summary.addedTerms).toEqual(['Whispering', 'Cohere', 'DeepSeek']);
	const store = unwrap(await dictionary.load());
	expect(store.entries.map((e) => e.enabled)).toEqual([true, false, false]);
	const session = createHotwordSession(dictionary);
	const prompts = await session.render(
		'威斯普林',
		'Keep it short',
		'{{input}}',
	);
	expect(prompts.systemPrompt).toContain('- Whispering（易误听：威斯普林）');
	expect(prompts.systemPrompt).not.toContain('Cohere');
	expect(prompts.userPrompt).toBe('威斯普林');
	await session.render('Whispering', '{{hotwords}}', '{{input}}');
	await session.recordHotwordHits('威斯普林', 'Whispering Whispering');
	unwrap(await extractor.extractFromHistory({ mode: 'recent' }));
	const after = unwrap(await dictionary.load());
	expect(after.entries).toHaveLength(2);
	expect(after.entries[0]).toMatchObject({
		term: 'WHISPERING',
		pinned: true,
		enabled: false,
		note: 'keep',
		userEdited: true,
		hitCount: 1,
		confidence: 0.8,
		aliases: ['威斯普林', 'new'],
	});
	expect(after.blocklist).toEqual(['cohere']);
	unwrap(await dictionary.unblockTerm('COHERE'));
	expect(unwrap(await dictionary.load()).blocklist).toEqual([]);
});

test('atomic save, corrupt backups and overlapping updates use a temporary directory', async () => {
	const root = await mkdtemp(join(tmpdir(), 'whispering-dictionary-'));
	const dir = join(root, 'dictionary');
	const fs = {
		exists: async (path: PathLike) => existsSync(path),
		mkdir,
		readTextFile: (path: string) => readFile(path, 'utf8'),
		writeTextFile: (path: string, data: string) => writeFile(path, data),
		rename,
	};
	try {
		const storage = fileStorage(async () => dir, fs);
		const db = createDictionary(storage);
		expect(unwrap(await db.load()).entries).toEqual([]);
		const { id } = unwrap(
			await db.upsertEntry({
				term: ' Test ',
				aliases: [' test', ' ', 'alias ', 'Alias'],
			}),
		);
		unwrap(await db.upsertEntry({ term: 'TEST' }));
		const jobs = Array.from({ length: 12 }, () =>
			db.recordHits({ injectedEntryIds: [id], finalOutput: 'Test' }),
		);
		await Promise.all([
			...jobs,
			db.togglePin(id),
			db.updateSettings({ autoInject: false }),
		]);
		const reloaded = unwrap(await createDictionary(storage).load());
		expect(reloaded.entries).toHaveLength(1);
		expect(reloaded.entries[0]).toMatchObject({
			hitCount: 12,
			pinned: true,
			aliases: ['alias'],
		});
		expect(reloaded.settings.autoInject).toBeFalse();
		const broken = createDictionary(
			fileStorage(async () => dir, {
				...fs,
				async rename() {
					throw new Error('disk');
				},
			}),
		);
		expect((await broken.togglePin(id)).error).toBeTruthy();
		expect(unwrap(await db.load()).entries[0]?.pinned).toBeTrue();
		await writeFile(join(dir, 'hotwords.json'), '{oops');
		await writeFile(join(dir, 'extractor-state.json'), '{}');
		expect(unwrap(await db.load()).entries).toEqual([]);
		expect(
			unwrap(await db.loadExtractorState()).lastProcessedTimestamp,
		).toBeNull();
		expect(
			(await readdir(dir)).filter((x) => x.includes('corrupt')),
		).toHaveLength(2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('the native path joiner is used for dictionary reads, temporary files and renames', async () => {
	const dir = 'X:\\Temp\\词库';
	const files = new Map<string, string>();
	const storage = fileStorage(
		async () => dir,
		{
			exists: async (path) => files.has(path),
			async mkdir() {},
			readTextFile: async (path) => files.get(path)!,
			async writeTextFile(path, contents) {
				expect(path).toBe(`${dir}\\hotwords.json.tmp`);
				files.set(path, contents);
			},
			async rename(from, to) {
				files.set(to, files.get(from)!);
				files.delete(from);
			},
		},
		async (...parts) => win32.join(...parts),
	);
	await storage.write('hotwords.json', 'saved');
	expect([...files.keys()]).toEqual([`${dir}\\hotwords.json`]);
	expect(await storage.read('hotwords.json')).toBe('saved');
});

test('manual add and rename unblock just their normalized terms so extraction can add aliases again', async () => {
	const { dictionary } = memory();
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () =>
			JSON.stringify({
				terms: ['Whispering', 'Typeless', 'Cohere'].map((term) =>
					candidate(term, 0.9, [`${term} alias`]),
				),
			}),
	);
	unwrap(await extractor.extractFromHistory(incremental));
	for (const { id } of unwrap(await dictionary.load()).entries)
		unwrap(await dictionary.deleteEntry({ id }));
	unwrap(
		await dictionary.upsertEntry({ term: ' WHISPERING ', allowUpdate: false }),
	);
	expect(unwrap(await dictionary.load()).blocklist).toEqual([
		'typeless',
		'cohere',
	]);
	const other = unwrap(await dictionary.upsertEntry({ term: 'other' }));
	unwrap(await dictionary.updateEntry({ id: other.id, term: ' typeLESS ' }));
	unwrap(await extractor.extractFromHistory({ mode: 'recent' }));
	const store = unwrap(await dictionary.load());
	expect(store.blocklist).toEqual(['cohere']);
	expect(store.entries.map((e) => [e.term, ...e.aliases])).toEqual([
		['WHISPERING', 'Whispering alias'],
		['typeLESS', 'Typeless alias'],
	]);
});

test('Quick-Add rejects duplicates atomically and programmatic upserts preserve existing fields', async () => {
	const { dictionary } = memory();
	const fields = {
		term: 'Whispering',
		category: 'product' as const,
		note: 'keep',
		aliases: ['威斯普林'],
		pinned: true,
		enabled: false,
	};
	const defaults = {
		term: ' whispering ',
		category: 'general' as const,
		note: '',
		aliases: [''],
	};
	const [original, duplicate] = await Promise.all([
		dictionary.upsertEntry({ ...fields, allowUpdate: false }),
		dictionary.upsertEntry({ ...defaults, allowUpdate: false }),
	]);
	expect(duplicate.error?.message).toBe('This term already exists.');
	expect(unwrap(await dictionary.load()).entries).toEqual([unwrap(original)]);
	unwrap(await dictionary.upsertEntry({ ...defaults, aliases: ['Whispring'] }));
	expect(unwrap(await dictionary.load()).entries[0]).toMatchObject({
		...fields,
		aliases: ['威斯普林', 'Whispring'],
	});
});

test('Home recording mode and dictionary source have separate Chinese translations', () => {
	expect(translateText('Manual')).toBe('手动录音');
	expect(translateText('Manual entry')).toBe('手动');
});

test('Mandarin syllable boundaries and fuzzy initials and finals', () => {
	expect(
		pinyin('阿八中国用花优化转移整理威斯普林热刺热词撰写转写最后'),
	).toEqual(
		'a ba zhong guo yong hua you hua zhuan yi zheng li wei si pu lin re ci re ci zhuan xie zhuan xie zui hou'.split(
			' ',
		),
	);
	expect(pinyin('工作')).toEqual(['gong', 'zuo']);
	for (const [a, b] of [
		['zhang', 'zan'],
		['chen', 'ceng'],
		['shi', 'si'],
		['lin', 'ning'],
		['fa', 'ha'],
		['ran', 'lan'],
	] as const)
		expect(fuzzySyllable(a)).toBe(fuzzySyllable(b));
});

function filled(count: number): DictionaryStore {
	const store = defaultStore();
	store.entries = Array.from({ length: count }, (_, i) =>
		newEntry({ term: `#${String(i).padStart(3, '0')}`, hitCount: count - i }),
	);
	return store;
}

test('80 enabled entries use a stable pinned, manual, frequency, term order. Disabled and empty inputs inject nothing', () => {
	const store = filled(80);
	store.entries.push(newEntry({ term: 'hidden', enabled: false }));
	store.entries[0]!.source = 'auto';
	store.entries[79]!.pinned = true;
	const small = buildHotwordPromptContext('', store);
	expect(small.injectedEntryIds).toHaveLength(80);
	expect(small.systemBlock.split('\n').slice(0, 2)).toEqual([
		'- #079',
		'- #001',
	]);
	expect(small.systemBlock.endsWith('#000')).toBeTrue();
	expect(small.userBlock).toBe('');
	store.entries.reverse();
	expect(buildHotwordPromptContext('hidden', store)).toEqual(small);
	store.settings.autoInject = false;
	const empty = { systemBlock: '', userBlock: '', injectedEntryIds: [] };
	expect(buildHotwordPromptContext('hello', store)).toEqual(empty);
	expect(buildHotwordPromptContext('hello', defaultStore())).toEqual(empty);
});

test('81+ uses a 40-entry core, up to 25 distinct dynamic terms, alias, pinyin and English recall', () => {
	const store = filled(80);
	store.entries.at(-1)!.pinned = true;
	for (const [input, term] of [
		['用花', '优化'],
		['转移', '整理'],
		['威斯普林', 'Whispering'],
		['热刺', '热词'],
		['撰写', '转写'],
		['typless', 'Typeless'],
		['whispring', 'Whispering'],
		['coher', 'Cohere'],
	] as const) {
		store.entries[80] = newEntry({ term });
		const ctx = buildHotwordPromptContext(`试试${input}。`, store);
		expect(ctx.systemBlock.split('\n')).toHaveLength(40);
		expect(ctx.systemBlock.startsWith('- #079')).toBeTrue();
		expect(ctx.userBlock).toBe(`- ${term}`);
	}
	store.entries.push(
		...Array.from({ length: 40 }, (_, i) =>
			newEntry({ term: `extra ${i}`, aliases: ['match'] }),
		),
	);
	const large = buildHotwordPromptContext('#079 MATCH', store);
	expect(large.userBlock.split('\n')).toHaveLength(25);
	expect(new Set(large.injectedEntryIds).size).toBe(65);
});

test('two-character recall rejects a single shared sound or a gap but retains close substitutions', () => {
	const store = filled(80);
	store.entries.push(newEntry({ term: '优化' }));
	const recall = (text: string) =>
		buildHotwordPromptContext(text, store).userBlock;
	for (const text of [
		'看花',
		'说话',
		'电话',
		'没有',
		'有的话',
		'有个花',
		'有空',
		'优',
	])
		expect(recall(text)).toBe('');
	expect(recall('用花')).toBe('- 优化');
	store.entries[80] = newEntry({ term: '整理' });
	expect(recall('转移')).toBe('- 整理');
	store.entries[80] = newEntry({ term: '优化器' });
	for (const text of ['优个化器', '优器', '优先器'])
		expect(recall(text)).toBe('- 优化器');
});

test('short ASCII terms and aliases need token boundaries in dynamic recall', () => {
	const store = filled(80);
	const terms = ['AI', 'UI', 'PR', 'uv', 'Go', 'OS'];
	store.entries.push(
		...terms.map((term) => newEntry({ term })),
		newEntry({ term: '界面', aliases: ['UX'] }),
	);
	const recall = (text: string) =>
		buildHotwordPromptContext(text, store).userBlock;
	expect(recall('main build print suv good host luxury AI2 3UI')).toBe('');
	for (const [i, text] of [
		'聊ai',
		'调UI',
		'开PR',
		'用uv安装',
		'Go!',
		'OS',
	].entries())
		expect(recall(text)).toBe(`- ${terms[i]}`);
	expect(recall('suv then use UV')).toBe('- uv');
	expect(recall('改UX。')).toContain('- 界面');
});

test('hit tracking skips embedded ASCII and counts standalone and mixed-language terms once', async () => {
	const { dictionary } = memory();
	const store = defaultStore();
	store.entries = ['AI', 'UI', 'PR', 'uv', 'Go', 'OS', 'C++', '优化'].map(
		(term) => newEntry({ term }),
	);
	unwrap(await dictionary.save(store));
	const session = createHotwordSession(dictionary);
	await session.render('test', '', '{{input}}');
	await session.recordHotwordHits(
		'test',
		'main build print suv good host AI9 7UI abc++',
	);
	expect(
		unwrap(await dictionary.load()).entries.every((e) => e.hitCount === 0),
	).toBeTrue();
	await session.recordHotwordHits(
		'test',
		'main AI 调UI 开pr 用UV安装 use uv Go! OS C++17 要优化代码',
	);
	expect(
		unwrap(await dictionary.load()).entries.every((e) => e.hitCount === 1),
	).toBeTrue();
});

test('explicit placements preserve literal input, dynamic sections precede dictation, missing storage is harmless', async () => {
	const { dictionary } = memory();
	unwrap(await dictionary.upsertEntry({ term: 'Typeless' }));
	const session = createHotwordSession(dictionary);
	expect(
		await session.render('$&{{hotwords}}', 'A{{hotwords}}', '{{input}}'),
	).toEqual({ systemPrompt: 'A- Typeless', userPrompt: '$&{{hotwords}}' });
	expect(await session.render('x', 'A', '{{hotwords}} {{input}}')).toEqual({
		systemPrompt: 'A',
		userPrompt: '- Typeless x',
	});
	const large = filled(80);
	large.entries.push(newEntry({ term: 'Typeless' }));
	unwrap(await dictionary.save(large));
	const dynamic = await createHotwordSession(dictionary).render(
		'typless',
		'A',
		'{{input}}',
	);
	expect(dynamic.userPrompt).toContain(
		'[本句相关候选热词]\n- Typeless\n\n[待整理原文]\ntypless',
	);
	const failed = createDictionary({
		async read() {
			throw new Error('unavailable');
		},
		async write() {},
	});
	expect(
		await createHotwordSession(failed).render(
			'text',
			'A{{hotwords}}',
			'{{input}}',
		),
	).toEqual({ systemPrompt: 'A', userPrompt: 'text' });
});

test('incremental oldest first, only commit valid batches, retry failures, recent scans leave cursor intact', async () => {
	const { dictionary } = memory();
	const data = history(135);
	data.recordings.push(
		{ ...data.recordings[0]!, id: 'fail', transcriptionStatus: 'FAILED' },
		{ ...data.recordings[0]!, id: 'empty', transcribedText: ' ' },
	);
	const batches: string[][] = [];
	const extractor = createExtractor(
		dictionary,
		async () => data,
		async ({ userPrompt }) => {
			batches.push(
				JSON.parse(userPrompt).pairs.map((p: { raw: string }) => p.raw),
			);
			return batches.length === 2 ? 'invalid' : '{"terms":[]}';
		},
	);
	expect((await extractor.extractFromHistory(incremental)).error).toBeTruthy();
	const partial = unwrap(await dictionary.loadExtractorState());
	expect(partial.processedRecordingIds).toHaveLength(25);
	expect(partial.lastRunSummary?.error).toBeTruthy();
	expect(
		unwrap(await extractor.extractFromHistory({ mode: 'recent' })).scannedCount,
	).toBe(50);
	expect(batches.slice(2, 4).flat()).toContain('raw 134');
	expect(
		unwrap(await dictionary.loadExtractorState()).lastProcessedTimestamp,
	).toBe(partial.lastProcessedTimestamp);
	expect(
		unwrap(await extractor.extractFromHistory(incremental)).scannedCount,
	).toBe(100);
	expect(batches[4]?.[0]).toBe('raw 25');
	expect(
		unwrap(await extractor.extractFromHistory(incremental)).scannedCount,
	).toBe(10);
	expect(
		unwrap(await extractor.extractFromHistory(incremental)).scannedCount,
	).toBe(0);
});

test('idle extraction waits for the threshold, respects opt-out and stops between batches when recording resumes', async () => {
	const { dictionary } = memory();
	let calls = 0;
	let idle = true;
	const data = history(19);
	let runReads = 0;
	data.getRuns = async () => {
		runReads++;
		return [];
	};
	const extractor = createExtractor(
		dictionary,
		async () => data,
		async () => {
			calls++;
			idle = false;
			return '{"terms":[]}';
		},
	);
	const background = () =>
		extractor.extractFromHistory(incremental, () => idle);
	unwrap(await background());
	expect(calls).toBe(0);
	expect(runReads).toBe(0);
	data.recordings = history(50).recordings;
	unwrap(await dictionary.updateSettings({ autoExtractEnabled: false }));
	unwrap(await background());
	expect(calls).toBe(0);
	unwrap(await dictionary.updateSettings({ autoExtractEnabled: true }));
	const pending = background();
	expect((await extractor.consolidateDictionary()).error).toBeTruthy();
	expect(unwrap(await pending).scannedCount).toBe(25);
	expect(calls).toBe(1);
	unwrap(await background());
	expect(calls).toBe(1);
});

test('cursor retains the next recording at the same timestamp and bounds the ID history', async () => {
	const { dictionary } = memory();
	const data = history(26);
	data.recordings[0]!.timestamp = data.recordings[1]!.timestamp;
	const state = unwrap(await dictionary.loadExtractorState());
	state.processedRecordingIds = Array.from(
		{ length: 500 },
		(_, i) => `previous-${i}`,
	);
	unwrap(await dictionary.saveExtractorState(state));
	let calls = 0;
	const extractor = createExtractor(
		dictionary,
		async () => data,
		async () => {
			if (++calls === 2) throw new Error('offline');
			return '{"terms":[]}';
		},
	);
	expect((await extractor.extractFromHistory(incremental)).error).toBeTruthy();
	expect(
		unwrap(await extractor.extractFromHistory(incremental)).scannedCount,
	).toBe(1);
	expect(
		unwrap(await dictionary.loadExtractorState()).processedRecordingIds,
	).toHaveLength(500);
});

test('gateway failure and malformed-only replies never consume history or persist sensitive errors', async () => {
	const { dictionary, files } = memory();
	let calls = 0;
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () => {
			if (!calls++) throw new Error('private gateway details');
			return '{"terms":[{"confidence":1,"term":"missing evidence"}]}';
		},
	);
	for (let i = 0; i < 2; i++) {
		expect(
			(await extractor.extractFromHistory(incremental)).error,
		).toBeTruthy();
		const state = unwrap(await dictionary.loadExtractorState());
		expect(state.processedRecordingIds).toEqual([]);
		expect(state.lastProcessedTimestamp).toBeNull();
		expect(files.get('extractor-state.json')).not.toContain(
			'private gateway details',
		);
	}
});

test('extraction trims and limits notes and fills only empty, unlocked automatic notes', async () => {
	const { dictionary } = memory();
	const store = defaultStore();
	store.entries = [
		newEntry({ term: 'Manual' }),
		newEntry({ term: 'Locked', source: 'auto', userEdited: true }),
		newEntry({ term: 'Existing', source: 'auto', note: 'keep' }),
		newEntry({ term: 'Empty', source: 'auto', note: ' ' }),
	];
	unwrap(await dictionary.save(store));
	const limit = '注'.repeat(59) + '🌏';
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () =>
			JSON.stringify({
				terms: [
					...store.entries.map((e) => ({
						...candidate(e.term),
						note: '  语音客户端  ',
					})),
					{ ...candidate('New'), note: `  ${limit}extra ` },
					{ ...candidate('Invalid'), note: 3 },
					candidate('Optional'),
				],
			}),
	);
	const summary = unwrap(await extractor.extractFromHistory(incremental));
	expect(summary.updatedTerms).toEqual(['Empty']);
	expect(summary.addedTerms).toEqual(['New', 'Optional']);
	expect(unwrap(await dictionary.load()).entries.map((e) => e.note)).toEqual([
		'',
		'',
		'keep',
		'语音客户端',
		limit,
		'',
	]);
});

test('manual removal, protected toggles and confidence promotions remain distinct', async () => {
	const { dictionary } = memory();
	const manual = unwrap(await dictionary.upsertEntry({ term: 'Manual' }));
	unwrap(await dictionary.deleteEntry({ id: manual.id }));
	unwrap(await dictionary.updateSettings({ autoEnableConfidence: 0.9 }));
	let confidence = 0.85;
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () =>
			JSON.stringify({
				terms: [
					candidate('First', confidence),
					candidate('Second', confidence),
				],
			}),
	);
	unwrap(await extractor.extractFromHistory(incremental));
	const before = unwrap(await dictionary.load());
	expect(before.blocklist).toEqual([]);
	expect(before.entries.map((entry) => entry.enabled)).toEqual([false, false]);
	const id = before.entries[0]!.id;
	unwrap(await dictionary.toggleEntry(id));
	unwrap(await dictionary.toggleEntry(id));
	confidence = 0.95;
	unwrap(await extractor.extractFromHistory({ mode: 'recent' }));
	const after = unwrap(await dictionary.load());
	expect(after.entries.map((entry) => entry.enabled)).toEqual([false, true]);
	expect(after.entries[0]?.userEdited).toBeTrue();
	expect(
		unwrap(
			await dictionary.recordHits({
				injectedEntryIds: [id],
				finalOutput: 'Second',
			}),
		),
	).toBe(0);
});

test('casing fixes and redundant aliases are checked locally before consolidation', async () => {
	const { dictionary } = memory();
	const store = defaultStore();
	store.entries.push(
		newEntry({
			source: 'auto',
			term: 'deepseek',
			aliases: ['Deep Seek', 'DS'],
		}),
		newEntry({ term: 'Typeless', aliases: ['Type less'] }),
	);
	unwrap(await dictionary.save(store));
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () =>
			JSON.stringify({
				merges: [{ from: 'deepseek', to: 'DeepSeek' }],
				redundantAliases: [
					{ term: 'DeepSeek', alias: 'Deep Seek' },
					{ term: 'DeepSeek', alias: 'DS' },
					{ term: 'Typeless', alias: 'Type less' },
				],
			}),
	);
	unwrap(await extractor.consolidateDictionary());
	const entries = unwrap(await dictionary.load()).entries;
	expect(entries.map((e) => [e.term, e.aliases])).toEqual([
		['DeepSeek', ['DS']],
		['Typeless', ['Type less']],
	]);
});

test('consolidation can fold auto spacing variants into manual entries, never removes locked or unrelated terms', async () => {
	const { dictionary } = memory();
	const store = defaultStore();
	const old = { source: 'auto' as const, createdAt: '2020-01-01' };
	store.entries = [
		newEntry({ term: 'DeepSeek', note: 'keep', enabled: false, hitCount: 3 }),
		newEntry({ ...old, term: 'deep seek', aliases: ['ds'], hitCount: 5 }),
		newEntry({ ...old, term: 'D eepSeek', userEdited: true }),
		newEntry({ ...old, term: 'Stale' }),
		newEntry({ ...old, term: 'Pinned', pinned: true }),
		newEntry({ ...old, term: 'Manual', source: 'manual' }),
	];
	unwrap(await dictionary.save(store));
	const extractor = createExtractor(
		dictionary,
		async () => history(),
		async () =>
			JSON.stringify({
				merges: [
					{ from: 'DeepSeek', to: 'deep seek' },
					{ from: 'deep seek', to: 'DeepSeek' },
					{ from: 'D eepSeek', to: 'DeepSeek' },
					{ from: 'Stale', to: 'DeepSeek' },
					{ from: 'Manual', to: 'manual' },
				],
			}),
	);
	expect(unwrap(await extractor.consolidateDictionary())).toMatchObject({
		mergedCount: 1,
		flaggedStaleCount: 1,
	});
	const entries = unwrap(await dictionary.load()).entries;
	expect(entries).toHaveLength(5);
	expect(entries[0]).toMatchObject({
		term: 'DeepSeek',
		enabled: false,
		note: 'keep',
		hitCount: 8,
		source: 'manual',
	});
	expect(entries[0]?.aliases).toContain('ds');
	expect(entries.filter((e) => e.staleCandidate).map((e) => e.term)).toEqual([
		'Stale',
	]);
});

test('selectAsrVocabulary respects autoInject, enabled, priority order, deduplication, and 80-term cap', () => {
	const store = filled(90);
	store.entries.push(
		newEntry({ term: 'Disabled', enabled: false }),
		newEntry({ term: 'Whispering', pinned: true, hitCount: 1 }),
		newEntry({ term: ' whispering ', hitCount: 50 }),
		newEntry({ term: '   ' }),
	);
	const vocab = selectAsrVocabulary(store);
	expect(vocab).toHaveLength(80);
	expect(vocab[0]).toBe('Whispering');
	expect(vocab).not.toContain('Disabled');
	expect(
		vocab.filter((term) => term.toLowerCase() === 'whispering'),
	).toHaveLength(1);

	store.settings.autoInject = false;
	expect(selectAsrVocabulary(store)).toEqual([]);
});

test('resolveExtractorModel prefers override, then transformation model, then deepseek-chat default', () => {
	expect(DEFAULT_EXTRACTOR_MODEL).toBe('deepseek-chat');
	expect(resolveExtractorModel(' custom-a ', 'custom-b')).toBe('custom-a');
	expect(resolveExtractorModel('   ', ' deepseek-reasoner ')).toBe(
		'deepseek-reasoner',
	);
	expect(resolveExtractorModel('', '   ')).toBe('deepseek-chat');
	expect(resolveExtractorModel(undefined, null)).toBe('deepseek-chat');
});
