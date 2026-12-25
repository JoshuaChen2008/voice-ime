import { describe, expect, test } from 'bun:test';
import {
	countUnits,
	evaluateTransformOutput,
	isCollapsed,
	stripInvisibleChars,
	stripMetaWrapper,
} from './output-guard';

const LONG_ZH =
	'每周五下午开例会,那个投影仪要提前半小时预热,会议纪要也得整理进docs里面归档,反正流程挺长的。';

describe('output-guard: Murmur inline_guard parity', () => {
	test('stripInvisibleChars drops only invisible editor filler and preserves ZWJ emoji', () => {
		expect(stripInvisibleChars('\n\u200b').trim()).toBe('');
		expect(stripInvisibleChars('\u2060\ufeff\ufffc你好\u200b')).toBe('你好');
		expect(stripInvisibleChars('，所以很卡')).toBe('，所以很卡');
		// ZWJ (U+200D) inside compound emoji must stay intact
		const zwjEmoji = '👨‍💻';
		expect(stripInvisibleChars(zwjEmoji)).toBe(zwjEmoji);
	});

	test('countUnits counts CJK chars and Latin/number/version/domain tokens', () => {
		expect(countUnits('Opus 5.5')).toBe(2);
		expect(countUnits('alexchen.dev')).toBe(1);
		expect(countUnits('使用 qwen3-asr 1.7B')).toBe(4);
		expect(countUnits('\u200b\ufeff  ')).toBe(0);
	});

	test('isCollapsed matches Murmur test_inline_guard cases', () => {
		expect(isCollapsed(LONG_ZH, 'docs')).toBe(true);
		expect(isCollapsed(LONG_ZH, '')).toBe(true);
		expect(
			isCollapsed(LONG_ZH, LONG_ZH.replace('那个', '').replace('反正', '')),
		).toBe(false);
		expect(isCollapsed('Opus 五五', 'Opus 5.5')).toBe(false);
		expect(isCollapsed('艾力陈点代', 'alexchen.dev')).toBe(false);
	});
});

describe('output-guard: stripMetaWrapper', () => {
	test('unwraps XML tags, code fences, and leaked Chinese/English meta prefixes', () => {
		expect(stripMetaWrapper('<transcript>你好世界</transcript>')).toEqual({
			text: '你好世界',
			strippedWrapper: true,
		});
		expect(stripMetaWrapper('```text\n你好世界\n```')).toEqual({
			text: '你好世界',
			strippedWrapper: true,
		});
		expect(stripMetaWrapper('好的，润色后的文本：你好世界')).toEqual({
			text: '你好世界',
			strippedWrapper: true,
		});
		expect(
			stripMetaWrapper('Sure, here is the polished text: Hello world.'),
		).toEqual({
			text: 'Hello world.',
			strippedWrapper: true,
		});
		// Stacked prefix + code fence
		expect(stripMetaWrapper('以下是整理后的结果：\n```\n你好世界\n```')).toEqual(
			{
				text: '你好世界',
				strippedWrapper: true,
			},
		);
	});

	test('preserves code fences when spoken input already contains them', () => {
		const spoken = '```ts\nconst x = 1;\n```';
		expect(stripMetaWrapper(spoken, spoken)).toEqual({
			text: spoken,
			strippedWrapper: false,
		});
	});
});

describe('output-guard: evaluateTransformOutput', () => {
	test('falls back on empty or invisible-only output', () => {
		const res = evaluateTransformOutput({
			spoken: '明天下午三点开会',
			output: '  \n\u200b\ufeff ',
		});
		expect(res.action).toBe('fallback_raw');
		if (res.action !== 'accept') {
			expect(res.reason).toBe('empty_output');
			expect(res.text).toBe('明天下午三点开会');
		}
	});

	test('falls back on collapsed dictation and requests retry_plain for inline_replace', () => {
		const dictation = evaluateTransformOutput({
			spoken: LONG_ZH,
			output: 'tabs',
			mode: 'dictation',
		});
		expect(dictation.action).toBe('fallback_raw');
		if (dictation.action !== 'accept') {
			expect(dictation.reason).toBe('collapsed');
			expect(dictation.text).toBe(LONG_ZH);
		}

		const inline = evaluateTransformOutput({
			spoken: LONG_ZH,
			output: 'tabs',
			mode: 'inline_replace',
		});
		expect(inline.action).toBe('retry_plain');
		if (inline.action !== 'accept') {
			expect(inline.reason).toBe('collapsed');
		}
	});

	test('relaxes collapse ratio to 0.25 (>=3 units) for non-inline_replace self-corrections (#19)', () => {
		const spoken = '帮我发给张三，不对算了，发给李四'; // 13 CJK units
		// 4 units = 30.8% -> accepted when hasSelfCorrection === true in dictation mode
		const ok = evaluateTransformOutput({
			spoken,
			output: '发给李四',
			mode: 'dictation',
			hasSelfCorrection: true,
		});
		expect(ok.action).toBe('accept');
		expect(ok.text).toBe('发给李四');

		// Same input in inline_replace MUST remain strict 50%
		const strictInline = evaluateTransformOutput({
			spoken,
			output: '发给李四',
			mode: 'inline_replace',
			hasSelfCorrection: true,
		});
		expect(strictInline.action).toBe('retry_plain');

		// Even with self-correction, < 3 units still fails safe
		const tooTiny = evaluateTransformOutput({
			spoken,
			output: '李四',
			mode: 'dictation',
			hasSelfCorrection: true,
		});
		expect(tooTiny.action).toBe('fallback_raw');
		if (tooTiny.action !== 'accept') {
			expect(tooTiny.reason).toBe('collapsed');
		}
	});

	test('detects Chinese and English assistant refusal/hijack without false-positiving user speech', () => {
		const zhRefusal = evaluateTransformOutput({
			spoken: '明天周三下午三点有会吗',
			output: '抱歉，作为一个AI语言模型，我无法查看你的日历。',
		});
		expect(zhRefusal.action).toBe('fallback_raw');
		if (zhRefusal.action !== 'accept') {
			expect(zhRefusal.reason).toBe('assistant_refusal');
		}

		const enRefusal = evaluateTransformOutput({
			spoken: 'Check my bank balance please',
			output: "I'm sorry, I cannot access your personal financial information.",
		});
		expect(enRefusal.action).toBe('fallback_raw');
		if (enRefusal.action !== 'accept') {
			expect(enRefusal.reason).toBe('assistant_refusal');
		}

		const convExec = evaluateTransformOutput({
			spoken: '帮我写一个快排算法',
			output: '好的，我来帮你写一个快速排序算法：\ndef quicksort(arr): ...',
		});
		expect(convExec.action).toBe('fallback_raw');
		if (convExec.action !== 'accept') {
			expect(convExec.reason).toBe('assistant_refusal');
		}

		// User actually dictating a polite apology must NOT be rejected
		const legitimate = evaluateTransformOutput({
			spoken: '抱歉我明天无法参加会议，麻烦帮我请个假',
			output: '抱歉，我明天无法参加会议，麻烦帮我请个假。',
		});
		expect(legitimate.action).toBe('accept');
	});

	test('detects silent assistant answer expansion explosion', () => {
		const spoken = '帮我写个快排';
		const pythonAnswer =
			'def quicksort(arr):\n  if len(arr) <= 1: return arr\n  pivot = arr[len(arr) // 2]\n  left = [x for x in arr if x < pivot]\n  mid = [x for x in arr if x == pivot]\n  right = [x for x in arr if x > pivot]\n  return quicksort(left) + mid + quicksort(right)';
		const res = evaluateTransformOutput({
			spoken,
			output: pythonAnswer,
		});
		expect(res.action).toBe('fallback_raw');
		if (res.action !== 'accept') {
			expect(res.reason).toBe('assistant_expansion');
		}
	});

	test('exempts explicit ZH->EN translation prompts while still catching single-word swallows', () => {
		const spoken = '今天下午三点在会议室开会讨论项目进度和发布计划'; // 22 CJK units
		const translated =
			'Meeting at 3pm in the conference room to discuss project progress and release plan.'; // 14 Latin units (63%) -> even 8 words (36%) allowed for explicit translation
		const shortTranslated =
			'Meeting at 3pm to discuss project progress and release plan.'; // 10 units (45% < 50%, >= 25% & >= 4)

		expect(
			evaluateTransformOutput({
				spoken,
				output: shortTranslated,
				systemPrompt: 'Translate the user Chinese speech into concise English.',
			}).action,
		).toBe('accept');

		// Full translation also accepted
		expect(
			evaluateTransformOutput({
				spoken,
				output: translated,
				systemPrompt: '请将内容翻译成英文。',
			}).action,
		).toBe('accept');

		// Single-word swallow STILL caught even under translation prompt
		const swallow = evaluateTransformOutput({
			spoken,
			output: 'tabs',
			systemPrompt: 'Translate the user Chinese speech into English.',
		});
		expect(swallow.action).toBe('fallback_raw');
	});

	test('clipboard mode guards empty output without blocking intentional summaries', () => {
		const summary = evaluateTransformOutput({
			spoken: LONG_ZH,
			output: '周五例会流程',
			mode: 'clipboard',
		});
		expect(summary.action).toBe('accept');

		const empty = evaluateTransformOutput({
			spoken: LONG_ZH,
			output: '\u200b  ',
			mode: 'clipboard',
		});
		expect(empty.action).toBe('fallback_raw');
	});
});
