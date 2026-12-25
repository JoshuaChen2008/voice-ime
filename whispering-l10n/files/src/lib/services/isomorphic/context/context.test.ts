import { expect, test } from 'bun:test';
import {
	parseRecordingMarkdown,
	recordingToMarkdown,
} from '../db/recording-markdown';
import type { Recording } from '../db/models';
import { selectAsrVocabulary } from '../dictionary/recall';
import { defaultStore, newEntry } from '../dictionary/schema';
import { classifyWindowsApp } from './app-classifier';
import { parseExcludedProcessNames } from './service';
import {
	extractContextHomophoneHints,
	extractContextTerms,
	looksLikeIdentifier,
} from './term-extractor';

test('classifyWindowsApp classifies Windows 11 apps and browser tab titles', () => {
	expect(classifyWindowsApp('Code.exe', 'actions.ts - whispering')).toEqual({
		appTier: 'coding_terminal',
		activeApp: 'Visual Studio Code',
	});
	expect(classifyWindowsApp('WindowsTerminal.exe', 'PowerShell')).toEqual({
		appTier: 'coding_terminal',
		activeApp: 'Windows Terminal',
	});
	expect(classifyWindowsApp('Weixin.exe', '微信')).toEqual({
		appTier: 'chat_social',
		activeApp: 'Weixin',
	});
	expect(classifyWindowsApp('WeChat.exe', 'WeChat')).toEqual({
		appTier: 'chat_social',
		activeApp: 'WeChat',
	});
	expect(classifyWindowsApp('Feishu.exe', '飞书')).toEqual({
		appTier: 'agent_chat',
		activeApp: 'Feishu',
	});
	expect(classifyWindowsApp('Obsidian.exe', 'Daily Note - Obsidian')).toEqual({
		appTier: 'note_writing',
		activeApp: 'Obsidian',
	});
	// Browser title refinement
	expect(
		classifyWindowsApp('msedge.exe', 'DeepSeek - Into the Unknown - Microsoft Edge'),
	).toEqual({
		appTier: 'agent_chat',
		activeApp: 'Microsoft Edge',
	});
	expect(
		classifyWindowsApp('chrome.exe', 'Product Roadmap - Notion - Google Chrome'),
	).toEqual({
		appTier: 'note_writing',
		activeApp: 'Google Chrome',
	});
	expect(
		classifyWindowsApp('chrome.exe', 'Discord | #engineering - Google Chrome'),
	).toEqual({
		appTier: 'chat_social',
		activeApp: 'Google Chrome',
	});
	expect(
		classifyWindowsApp('msedge.exe', 'YouTube - Microsoft Edge'),
	).toEqual({
		appTier: 'browser_general',
		activeApp: 'Microsoft Edge',
	});
	expect(classifyWindowsApp('CustomApp.exe', 'Dashboard')).toEqual({
		appTier: 'unknown',
		activeApp: 'CustomApp',
	});
	expect(classifyWindowsApp('Code.exe', 'Whispering', true)).toEqual({
		appTier: 'unknown',
		activeApp: null,
	});
});

test('looksLikeIdentifier and extractContextTerms filter stopwords, enforce frequency, and honor blocklist', () => {
	expect(looksLikeIdentifier('RecordingContextSnapshot')).toBe(true);
	expect(looksLikeIdentifier('Qwen3')).toBe(true);
	expect(looksLikeIdentifier('server.py')).toBe(true);
	expect(looksLikeIdentifier('voice-ime')).toBe(true);
	expect(looksLikeIdentifier('CUDA')).toBe(true);
	expect(looksLikeIdentifier('THE')).toBe(false);
	expect(looksLikeIdentifier('AI')).toBe(false);
	expect(looksLikeIdentifier('OK')).toBe(false);

	const terms = extractContextTerms(
		{
			windowTitle: 'RecordingContextSnapshot.ts - voice-ime',
			inlineText: 'using Qwen3-ASR and server.py',
			screenText:
				'Hello world. DeepSeek appears once here. DeepSeek appears twice here. Singleword only once. CUDA and THE and OK.',
		},
		{ blocklist: ['server.py'] },
	);

	expect(terms).toContain('RecordingContextSnapshot.ts');
	expect(terms).toContain('voice-ime');
	expect(terms).toContain('Qwen3-ASR');
	expect(terms).toContain('DeepSeek');
	expect(terms).toContain('CUDA');
	expect(terms).not.toContain('server.py');
	expect(terms).not.toContain('Singleword');
	expect(terms).not.toContain('THE');
	expect(terms).not.toContain('OK');
	// windowTitle weight (3) ranks above single screenText occurrence (1)
	expect(terms.indexOf('RecordingContextSnapshot.ts')).toBeLessThan(
		terms.indexOf('CUDA'),
	);
});

test('selectAsrVocabulary keeps 2-arg compat, merges ephemeral extraTerms up to totalCap 96, and filters blocklist', () => {
	const store = defaultStore();
	store.blocklist = ['blockedterm'];
	for (let i = 0; i < 85; i++) {
		store.entries.push(
			newEntry({
				term: `Term${String(i).padStart(3, '0')}`,
				pinned: i < 2,
			}),
		);
	}

	// Existing 2-arg behavior untouched
	const base = selectAsrVocabulary(store, 80);
	expect(base).toHaveLength(80);
	expect(base[0]).toBe('Term000');

	// Positional 4-arg merge with dedup, blocklist, and totalCap = 96
	const extra = [
		'term000', // duplicate case-insensitively
		'BlockedTerm', // in blocklist
		...Array.from({ length: 24 }, (_, i) => `OcrSymbol${i}`),
	];
	const merged = selectAsrVocabulary(store, 80, extra, 96);
	expect(merged).toHaveLength(96);
	expect(merged.slice(0, 80)).toEqual(base);
	expect(merged).toContain('OcrSymbol0');
	expect(merged).not.toContain('BlockedTerm');
	expect(merged.filter((t) => t.toLowerCase() === 'term000')).toHaveLength(1);
});

test('extractContextHomophoneHints recalls CJK homophones and cross-script identifiers within budget', () => {
	const hints = extractContextHomophoneHints(
		'我们在做数据标住和内存谢漏排查，请打开威斯普林',
		{
			windowTitle: 'Whispering - 项目文档',
			screenText:
				'今日任务：数据标注流程优化、内存泄漏监控告警。反复提到的热词：热词。',
		},
		{ maxHints: 6, budgetMs: 25 },
	);

	const candidates = hints.map((h) => h.candidate);
	expect(candidates).toContain('数据标注');
	expect(candidates).toContain('内存泄漏');
	expect(candidates).toContain('Whispering');

	// Already verbatim words produce zero redundant hints
	const none = extractContextHomophoneHints('我们在做数据标注', {
		screenText: '数据标注',
	});
	expect(none).toHaveLength(0);

	// 2-char CJK gram seen only once on screen does not trigger noisy match
	const singleBigram = extractContextHomophoneHints('请修改配制一下', {
		screenText: '这里只有一次配置。',
	});
	expect(singleBigram.map((h) => h.candidate)).not.toContain('配置');

	// 2-char CJK gram seen >=2x on screen matches fuzzy pinyin
	const repeatedBigram = extractContextHomophoneHints('请修改配制一下', {
		screenText: '系统配置与默认配置都很重要。',
	});
	expect(repeatedBigram.map((h) => h.candidate)).toContain('配置');
});

test('parseExcludedProcessNames splits mixed delimiters cleanly', () => {
	expect(
		parseExcludedProcessNames('mstsc.exe, MyBank.exe，KeePass; \n Foo.exe '),
	).toEqual(['mstsc.exe', 'MyBank.exe', 'KeePass', 'Foo.exe']);
});

test('Recording .md frontmatter is backwards-compatible and omits undefined optional fields', () => {
	// Legacy .md without activeApp/appTier/windowTitle still parses cleanly
	const legacyMd = [
		'---',
		'id: rec-legacy',
		'title: ""',
		'subtitle: ""',
		'timestamp: "2026-12-20T10:00:00.000Z"',
		'createdAt: "2026-12-20T10:00:00.000Z"',
		'updatedAt: "2026-12-20T10:00:00.000Z"',
		'transcriptionStatus: DONE',
		'---',
		'hello world',
	].join('\n');
	const parsedLegacy = parseRecordingMarkdown(legacyMd);
	expect(parsedLegacy).not.toBeNull();
	expect(parsedLegacy?.id).toBe('rec-legacy');
	expect(parsedLegacy?.activeApp).toBeUndefined();

	// Explicit undefined optional fields must NOT throw js-yaml YAMLException
	const recWithUndefined: Recording = {
		id: 'rec-new-1',
		title: '',
		subtitle: '',
		timestamp: '2026-12-25T10:00:00.000Z',
		createdAt: '2026-12-25T10:00:00.000Z',
		updatedAt: '2026-12-25T10:00:00.000Z',
		transcribedText: '测试内容',
		transcriptionStatus: 'DONE',
		activeApp: undefined,
		appTier: undefined,
		windowTitle: undefined,
	};
	const md1 = recordingToMarkdown(recWithUndefined);
	expect(md1).not.toContain('activeApp');
	expect(parseRecordingMarkdown(md1)?.transcribedText.trim()).toBe('测试内容');

	// Populated metadata round-trips cleanly
	const recWithMeta: Recording = {
		...recWithUndefined,
		id: 'rec-new-2',
		activeApp: 'Weixin',
		appTier: 'chat_social',
		windowTitle: '微信',
	};
	const md2 = recordingToMarkdown(recWithMeta);
	const parsed2 = parseRecordingMarkdown(md2);
	expect(parsed2).toMatchObject({
		id: 'rec-new-2',
		activeApp: 'Weixin',
		appTier: 'chat_social',
		windowTitle: '微信',
	});
});
