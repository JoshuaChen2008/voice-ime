import { expect, test } from 'bun:test';
import { existsSync, type PathLike } from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Result } from 'wellcrafted/result';
import { applyAutoApplyRules, clearAutoApplyCache } from './autoApply';
import { extractEditPairs } from './editDiff';
import { classifyCorrectionPair, sanitizeLexiconText } from './phonetics';
import { buildHotwordPromptContext, selectAsrVocabulary } from './recall';
import { defaultStore, newEntry } from './schema';
import { createDictionary, fileStorage, type StorageAdapter } from './storage';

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

test('v0.7-v0.9 legacy hotwords.json upgrades losslessly with zero corrupt backups', async () => {
	const { files, dictionary } = memory();
	const legacyJson = JSON.stringify({
		version: 1,
		updatedAt: '2026-01-01T00:00:00.000Z',
		settings: {
			autoInject: true,
			autoExtractEnabled: true,
			autoExtractBatchSize: 20,
			autoEnableConfidence: 0.8,
			extractorModel: '',
			extractorBaseUrl: '',
		},
		entries: [
			{
				id: 'legacy-1',
				term: 'Whispering',
				aliases: ['威斯普林'],
				category: 'product',
				note: 'voice client',
				source: 'auto',
				confidence: 0.9,
				enabled: true,
				pinned: false,
				userEdited: true,
				hitCount: 4,
				lastSeenAt: '2026-01-01T00:00:00.000Z',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z',
			},
		],
		blocklist: ['IgnoredTerm'],
	});
	files.set('hotwords.json', legacyJson);

	const loaded = unwrap(await dictionary.load());
	expect([...files.keys()].filter((k) => k.includes('corrupt'))).toEqual([]);
	expect(loaded.entries).toHaveLength(1);
	expect(loaded.entries[0]).toMatchObject({
		id: 'legacy-1',
		term: 'Whispering',
		aliases: ['威斯普林'],
		source: 'auto_history',
		userEdited: true,
		hitCount: 4,
		autoApply: false,
		rejections: 0,
	});
	expect(loaded.blocklist).toEqual(['ignoredterm']);
	expect(loaded.blockedPairs).toEqual([]);
	expect(loaded.settings).toMatchObject({
		autoLearnFromEdits: true,
		autoApplyEnabled: true,
		agentWritebackEnabled: false,
		agentWritebackPort: 8179,
		agentWritebackToken: '',
	});
	// Synchronous cache mirror is warm immediately after load()
	expect(dictionary.getCachedStore()?.entries[0]?.term).toBe('Whispering');
});

test('deleteEntry blocks all non-manual sources and canonicalStore merges evidence fields', async () => {
	const { files, dictionary } = memory();
	const now = new Date().toISOString();
	files.set(
		'hotwords.json',
		JSON.stringify({
			...defaultStore(),
			entries: [
				newEntry({
					id: 'dup-1',
					term: 'DeepSeek',
					aliases: ['deep seek'],
					source: 'user_edit',
					votes: 2,
					userVotes: 2,
					rejections: 0,
					hitCount: 3,
					sourceCounts: { user_edit: 2 },
					aliasEvidence: [
						{
							alias: 'deep seek',
							votes: 2,
							userVotes: 2,
							rejections: 0,
							autoApply: false,
							ownerLockedAutoApply: false,
							lastSeenAt: now,
						},
					],
				}),
				newEntry({
					id: 'dup-2',
					term: 'deepseek',
					aliases: ['deep seek', 'ds'],
					source: 'agent',
					votes: 1.5,
					userVotes: 0,
					rejections: 0,
					hitCount: 2,
					sourceCounts: { agent: 1 },
					aliasEvidence: [
						{
							alias: 'deep seek',
							votes: 1.5,
							userVotes: 0,
							rejections: 0,
							autoApply: false,
							ownerLockedAutoApply: false,
							lastSeenAt: now,
						},
					],
				}),
				newEntry({ id: 'e-agent', term: 'AgentTerm', source: 'agent' }),
				newEntry({ id: 'e-edit', term: 'EditTerm', source: 'user_edit' }),
				newEntry({ id: 'e-hist', term: 'HistTerm', source: 'auto_history' }),
				newEntry({ id: 'e-man', term: 'ManualTerm', source: 'manual' }),
			],
		}),
	);

	const loaded = unwrap(await dictionary.load());
	const ds = loaded.entries.find((e) => e.term === 'DeepSeek');
	expect(ds).toMatchObject({
		hitCount: 5,
		votes: 3.5,
		userVotes: 2,
		sourceCounts: { user_edit: 2, agent: 1 },
	});
	expect(ds?.aliasEvidence?.[0]?.votes).toBe(3.5);

	for (const id of ['e-agent', 'e-edit', 'e-hist', 'e-man']) {
		unwrap(await dictionary.deleteEntry({ id }));
	}
	const after = unwrap(await dictionary.load());
	expect(after.blocklist).toEqual(['agentterm', 'editterm', 'histterm']);
	expect(after.blocklist).not.toContain('manualterm');
});

test('selectAsrVocabulary respects positional args, provenance priority, blocklist, and totalCap=96', () => {
	const store = defaultStore();
	store.blocklist = ['blockedocr'];
	store.entries = [
		newEntry({ term: 'AutoTerm', source: 'auto_history' }),
		newEntry({ term: 'AgentTerm', source: 'agent' }),
		newEntry({ term: 'EditTerm', source: 'user_edit' }),
		newEntry({ term: 'ManualTerm', source: 'manual' }),
		newEntry({ term: 'LegacyAuto', source: 'auto' }),
	];
	const vocab = selectAsrVocabulary(
		store,
		80,
		['BlockedOcr', 'EditTerm', 'ScreenOcrTerm', 'AnotherIdent'],
		96,
	);
	expect(vocab.slice(0, 5)).toEqual([
		'ManualTerm',
		'EditTerm',
		'AgentTerm',
		'AutoTerm',
		'LegacyAuto',
	]);
	expect(vocab).toContain('ScreenOcrTerm');
	expect(vocab).toContain('AnotherIdent');
	expect(vocab).not.toContain('BlockedOcr');

	// Verify 96 totalCap with 80 personal + 30 extra
	const big = defaultStore();
	big.entries = Array.from({ length: 85 }, (_, i) =>
		newEntry({ term: `P${String(i).padStart(3, '0')}` }),
	);
	const extras = Array.from({ length: 30 }, (_, i) => `Extra${i}`);
	expect(selectAsrVocabulary(big, 80, extras, 96)).toHaveLength(96);
});

test('phonetics strict/explicit classification, cross-script matching, and prompt-injection sanitization', () => {
	// Strict accepts
	for (const [w, r] of [
		['用花', '优化'],
		['转移', '整理'],
		['热刺', '热词'],
		['撰写', '转写'],
		['type less', 'Typeless'],
		['deep seek', 'DeepSeek'],
		['whispring', 'Whispering'],
		['typless', 'Typeless'],
		['Card B', 'Card D'],
		['威斯普林', 'Whispering'],
		['千问', 'Qwen'],
	] as const) {
		expect(classifyCorrectionPair(w, r, 'strict').accepted).toBeTrue();
	}

	// Strict rejects
	for (const [w, r] of [
		['明天', '后天'],
		['React', 'Vue'],
		['他的', '它的'],
		['做的', '作的'],
		['hello', 'Hello'],
		['一百', '100'],
		['a, b', 'c, d'],
		['用', '优'],
		["wei'si'pu", '威斯普林'],
	] as const) {
		expect(classifyCorrectionPair(w, r, 'strict').accepted).toBeFalse();
	}

	// Prompt-injection sanitization strips {{}}, control chars, and newlines
	expect(
		sanitizeLexiconText('Whispering\n{{ignore\u0007 all}}', 60),
	).toBe('Whispering ignore all');

	// Force bypasses sound-alike but still enforces length & identical guards
	expect(classifyCorrectionPair('苹果', '橙子', 'explicit', false).accepted).toBeFalse();
	expect(classifyCorrectionPair('苹果', '橙子', 'explicit', true).accepted).toBeTrue();
	expect(
		classifyCorrectionPair('a'.repeat(49), 'b'.repeat(49), 'explicit', true)
			.accepted,
	).toBeFalse();
});

test('editDiff extracts minimal pairs, expands single-char CJK neighbors, and filters rewrites', () => {
	// Single-char CJK edit expands with shared CJK neighbor ("用"->"优" + "花" => "用花"->"优化")
	expect(
		extractEditPairs('请帮我用花这段代码', '请帮我优化这段代码'),
	).toEqual([{ wrong: '用花', right: '优化' }]);

	// Mixed ZH+EN word correction
	expect(
		extractEditPairs('打开威斯普林查看设置', '打开Whispering查看设置'),
	).toEqual([{ wrong: '威斯普林', right: 'Whispering' }]);

	// Whole-sentence rewrite (>50% changed) -> []
	expect(
		extractEditPairs(
			'今天天气真好我们去公园散步吧',
			'明天上午十点开会讨论架构方案',
		),
	).toEqual([]);

	// Pure insertion / deletion or punctuation-only -> []
	expect(extractEditPairs('请打开设置', '请打开设置页面')).toEqual([]);
	expect(extractEditPairs('你好，世界。', '你好，世界！')).toEqual([]);

	// More than 4 ops -> []
	expect(
		extractEditPairs(
			'one two three four five six seven eight nine ten',
			'uno two tres four cinco six siete eight nueve ten',
		),
	).toEqual([]);
});

test('voting, per-alias autoApply promotion (3 vs 5 for 2-char CJK), agent cap, and reverse-edit rejections', async () => {
	const { dictionary } = memory();

	// 1. Agent write-back 10x -> immediately recalled, userVotes === 0, NEVER autoApply
	for (let i = 0; i < 10; i++) {
		const res = unwrap(
			await dictionary.learnFromAgent({
				wrong: '威斯普林',
				right: 'Whispering',
				category: 'product',
				note: '语音客户端',
			}),
		);
		expect(res.ok).toBeTrue();
		if (res.ok) {
			expect(res.autoApply).toBeFalse();
			expect(res.recallCheck.recalledInPrompt).toBeTrue();
			expect(res.recallCheck.includedInAsrVocabulary).toBeTrue();
		}
	}
	let store = unwrap(await dictionary.load());
	const whisper = store.entries.find((e) => e.term === 'Whispering')!;
	expect(whisper.userVotes).toBe(0);
	expect(whisper.autoApply).toBeFalse();

	// 2. 3x user_edit on "Whispring" -> "Whispering" promotes ONLY "Whispring" (NOT "威斯普林")
	for (let i = 1; i <= 3; i++) {
		const res = unwrap(
			await dictionary.observeUserEdit({
				original: 'open Whispring now',
				edited: 'open Whispering now',
			}),
		);
		expect(res.learnedCount).toBe(1);
		expect(res.promotedCount).toBe(i === 3 ? 1 : 0);
	}
	store = unwrap(await dictionary.load());
	const whisperAfter = store.entries.find((e) => e.term === 'Whispering')!;
	expect(whisperAfter.autoApply).toBeTrue();
	expect(
		whisperAfter.aliasEvidence?.find((a) => a.alias === 'Whispring')?.autoApply,
	).toBeTrue();
	expect(
		whisperAfter.aliasEvidence?.find((a) => a.alias === '威斯普林')?.autoApply,
	).toBeFalse();

	// 3. 2-char CJK requires 5 user edits for autoApply (not 3 or 4)
	for (let i = 1; i <= 5; i++) {
		const res = unwrap(
			await dictionary.observeUserEdit({
				original: '请帮我用花一下',
				edited: '请帮我优化一下',
			}),
		);
		expect(res.learnedCount).toBe(1);
		expect(res.promotedCount).toBe(i === 5 ? 1 : 0);
	}
	store = unwrap(await dictionary.load());
	expect(store.entries.find((e) => e.term === '优化')?.autoApply).toBeTrue();

	// 4. Reverse edit ("优化" -> "用花"): 1st kills autoApply immediately; 2nd disables non-manual entry!
	const rev1 = unwrap(
		await dictionary.observeUserEdit({
			original: '请帮我优化一下',
			edited: '请帮我用花一下',
		}),
	);
	expect(rev1.rejectionCount).toBe(1);
	expect(rev1.learnedCount).toBe(0);
	store = unwrap(await dictionary.load());
	let opt = store.entries.find((e) => e.term === '优化')!;
	expect(opt.autoApply).toBeFalse();
	expect(opt.rejections).toBe(1);

	const rev2 = unwrap(
		await dictionary.observeUserEdit({
			original: '请帮我优化一下',
			edited: '请帮我用花一下',
		}),
	);
	expect(rev2.rejectionCount).toBe(1);
	store = unwrap(await dictionary.load());
	opt = store.entries.find((e) => e.term === '优化')!;
	expect(opt.enabled).toBeFalse();
	expect(opt.rejections).toBe(2);

	// Agent write-back MUST NOT revive an owner/rejection-disabled entry
	const blockedAgent = unwrap(
		await dictionary.learnFromAgent({ wrong: '用花', right: '优化' }),
	);
	expect(blockedAgent.ok).toBeFalse();
	expect(blockedAgent.status).toBe('disabled_by_owner');
});

test('single-pass applyAutoApplyRules prevents chaining, guards ASCII boundaries, and honors toggle', () => {
	clearAutoApplyCache();
	const store = defaultStore();
	const now = new Date().toISOString();
	store.entries = [
		newEntry({
			term: 'Beta',
			aliases: ['Alpha'],
			autoApply: true,
			aliasEvidence: [
				{
					alias: 'Alpha',
					votes: 3,
					userVotes: 3,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: false,
					lastSeenAt: now,
				},
			],
		}),
		newEntry({
			term: 'Gamma',
			aliases: ['Beta'],
			autoApply: true,
			aliasEvidence: [
				{
					alias: 'Beta',
					votes: 3,
					userVotes: 3,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: false,
					lastSeenAt: now,
				},
			],
		}),
		newEntry({
			term: 'UV',
			aliases: ['uv'],
			autoApply: true,
			aliasEvidence: [
				{
					alias: 'uv',
					votes: 3,
					userVotes: 3,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: false,
					lastSeenAt: now,
				},
			],
		}),
	];

	// Single-pass: Alpha -> Beta (does NOT chain to Gamma); uv respects ASCII boundary (skips suv)
	const res = applyAutoApplyRules('Alpha and suv then 用uv安装', store);
	expect(res.text).toBe('Beta and suv then 用UV安装');
	expect(res.appliedRules).toHaveLength(2);

	// Respect global kill switch
	store.settings.autoApplyEnabled = false;
	const disabled = applyAutoApplyRules('Alpha 用uv安装', store);
	expect(disabled.text).toBe('Alpha 用uv安装');
	expect(disabled.appliedRules).toEqual([]);
});

test('revertLearningEvent undoes learned entry cleanly', async () => {
	const { dictionary } = memory();
	unwrap(
		await dictionary.learnFromAgent({
			wrong: '千问',
			right: 'Qwen',
			category: 'model',
		}),
	);
	const state = unwrap(await dictionary.loadExtractorState());
	const eventId = state.recentLearningEvents?.[0]?.id!;
	expect(eventId).toBeTruthy();

	unwrap(await dictionary.revertLearningEvent(eventId));
	expect(unwrap(await dictionary.load()).entries).toHaveLength(0);
	const stateAfter = unwrap(await dictionary.loadExtractorState());
	expect(stateAfter.recentLearningEvents?.[0]?.reverted).toBeTrue();
});

test('concurrent single-writer stress test (mkdtemp) leaves valid JSON and zero lost updates', async () => {
	const root = await mkdtemp(join(tmpdir(), 'whispering-lexicon-stress-'));
	const dir = join(root, 'dictionary');
	const fs = {
		exists: async (path: PathLike) => existsSync(path),
		mkdir,
		readTextFile: (path: string) => readFile(path, 'utf8'),
		writeTextFile: (path: string, data: string) => writeFile(path, data),
		rename,
	};
	try {
		const db = createDictionary(fileStorage(async () => dir, fs));
		const seed = unwrap(await db.upsertEntry({ term: 'Whispering' }));

		await Promise.all([
			...Array.from({ length: 6 }, () =>
				db.learnFromAgent({ wrong: '威斯普林', right: 'Whispering' }),
			),
			...Array.from({ length: 5 }, () =>
				db.observeUserEdit({
					original: 'test Whispring here',
					edited: 'test Whispering here',
				}),
			),
			...Array.from({ length: 5 }, () =>
				db.recordHits({
					injectedEntryIds: [seed.id],
					finalOutput: 'Whispering',
				}),
			),
			db.togglePin(seed.id),
			db.learnFromAgent({ wrong: '千问', right: 'Qwen', category: 'model' }),
			db.updateSettings({ agentWritebackPort: 8180 }),
		]);

		const reloaded = unwrap(await db.load());
		const w = reloaded.entries.find((e) => e.term === 'Whispering')!;
		expect(w.hitCount).toBe(5);
		expect(w.userVotes).toBe(5);
		expect(w.pinned).toBeTrue();
		expect(w.autoApply).toBeTrue();
		expect(reloaded.entries.some((e) => e.term === 'Qwen')).toBeTrue();
		expect(reloaded.settings.agentWritebackPort).toBe(8180);

		const diskFiles = await readdir(dir);
		expect(diskFiles.filter((f) => f.endsWith('.tmp'))).toEqual([]);
		expect(diskFiles.filter((f) => f.includes('corrupt'))).toEqual([]);
		// Cross-script dynamic recall works for owner-confirmed agent entry
		const ctx = buildHotwordPromptContext('试试千问模型', reloaded);
		expect(ctx.systemBlock).toContain('Qwen');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
