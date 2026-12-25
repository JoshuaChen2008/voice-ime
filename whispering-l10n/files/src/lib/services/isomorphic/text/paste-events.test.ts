import { beforeEach, describe, expect, test } from 'bun:test';
import {
	attachLateReadOverlayHandler,
	emitPasteCompleted,
	handlePasteLateRead,
	isPasteSuccessfulStatus,
	type PasteCompletedEvent,
	type PasteOutcome,
	registerLateReadWatch,
	resetPasteEventsForTests,
	resolveDeliveryPlan,
	resolveOverlayFeedback,
	resolveTransformationFailureFallbackPlan,
	shouldDeferTranscriptionDelivery,
	subscribePasteCompleted,
} from './paste-events';

beforeEach(() => {
	resetPasteEventsForTests();
});

describe('delivery reconciliation & single terminal delivery (#19)', () => {
	test('default copy+paste+restore NEVER runs pre-paste copyToClipboard', () => {
		const plan = resolveDeliveryPlan({
			copyToClipboardOnSuccess: true,
			writeToCursorOnSuccess: true,
			restoreClipboard: true,
		});
		expect(plan).toEqual({
			shouldCopyBeforePaste: false,
			shouldWriteToCursor: true,
			restoreClipboard: true,
		});
	});

	test('clipboard-only mode copies cleanly when writeToCursor is false', () => {
		const plan = resolveDeliveryPlan({
			copyToClipboardOnSuccess: true,
			writeToCursorOnSuccess: false,
			restoreClipboard: true,
		});
		expect(plan).toEqual({
			shouldCopyBeforePaste: true,
			shouldWriteToCursor: false,
			restoreClipboard: false,
		});
	});

	test('non-restoring paste keeps clipboard write inside writeToCursor with restoreClipboard=false', () => {
		const plan = resolveDeliveryPlan({
			copyToClipboardOnSuccess: true,
			writeToCursorOnSuccess: true,
			restoreClipboard: false,
		});
		expect(plan).toEqual({
			shouldCopyBeforePaste: false,
			shouldWriteToCursor: true,
			restoreClipboard: false,
		});
	});

	test('defers stage-1 delivery whenever an active transformation will run', () => {
		// Active transformation with transform-paste enabled -> defer stage 1
		expect(
			shouldDeferTranscriptionDelivery({
				hasActiveTransformation: true,
				transcriptionWriteToCursor: false,
				transformationWriteToCursor: true,
			}),
		).toBe(true);
		// Active transformation with both writeToCursor enabled -> defer stage 1
		expect(
			shouldDeferTranscriptionDelivery({
				hasActiveTransformation: true,
				transcriptionWriteToCursor: true,
				transformationWriteToCursor: true,
			}),
		).toBe(true);
		// Active transformation with neither writeToCursor enabled (clipboard-only transform) -> defer stage 1
		expect(
			shouldDeferTranscriptionDelivery({
				hasActiveTransformation: true,
				transcriptionWriteToCursor: false,
				transformationWriteToCursor: false,
			}),
		).toBe(true);
		// Explicit edge case: raw paste + clipboard-only transform -> allow stage 1
		expect(
			shouldDeferTranscriptionDelivery({
				hasActiveTransformation: true,
				transcriptionWriteToCursor: true,
				transformationWriteToCursor: false,
			}),
		).toBe(false);
		// No active transformation -> never defer
		expect(
			shouldDeferTranscriptionDelivery({
				hasActiveTransformation: false,
				transcriptionWriteToCursor: false,
				transformationWriteToCursor: true,
			}),
		).toBe(false);
	});

	test('falls back to pasting or copying raw transcript when stage-1 was deferred and LLM fails (#44 MF-1)', () => {
		// Default (txWrite=true, tfWrite=true): stage-1 deferred -> LLM error MUST paste raw transcript
		const deferredBothWrite = shouldDeferTranscriptionDelivery({
			hasActiveTransformation: true,
			transcriptionWriteToCursor: true,
			transformationWriteToCursor: true,
		});
		expect(deferredBothWrite).toBe(true);
		expect(
			resolveTransformationFailureFallbackPlan({
				deferredStage1Delivery: deferredBothWrite,
				fallbackPasteRawOnError: true,
				transformationWriteToCursor: true,
				transformationCopyToClipboard: true,
				transcriptionCopyToClipboard: true,
			}),
		).toBe('paste');

		// Clipboard-only mode (txWrite=false, tfWrite=false, copy=true): stage-1 deferred -> LLM error copies raw
		const deferredClipboardOnly = shouldDeferTranscriptionDelivery({
			hasActiveTransformation: true,
			transcriptionWriteToCursor: false,
			transformationWriteToCursor: false,
		});
		expect(deferredClipboardOnly).toBe(true);
		expect(
			resolveTransformationFailureFallbackPlan({
				deferredStage1Delivery: deferredClipboardOnly,
				fallbackPasteRawOnError: true,
				transformationWriteToCursor: false,
				transformationCopyToClipboard: true,
				transcriptionCopyToClipboard: false,
			}),
		).toBe('copy');
		expect(
			resolveTransformationFailureFallbackPlan({
				deferredStage1Delivery: deferredClipboardOnly,
				fallbackPasteRawOnError: true,
				transformationWriteToCursor: false,
				transformationCopyToClipboard: false,
				transcriptionCopyToClipboard: true,
			}),
		).toBe('copy');

		// When fallbackPasteRawOnError is disabled, still copies raw if copy-on-success is enabled
		expect(
			resolveTransformationFailureFallbackPlan({
				deferredStage1Delivery: true,
				fallbackPasteRawOnError: false,
				transformationWriteToCursor: true,
				transformationCopyToClipboard: true,
				transcriptionCopyToClipboard: true,
			}),
		).toBe('copy');

		// When stage-1 was NOT deferred (txWrite=true, tfWrite=false), raw was already delivered
		expect(
			resolveTransformationFailureFallbackPlan({
				deferredStage1Delivery: false,
				fallbackPasteRawOnError: true,
				transformationWriteToCursor: false,
				transformationCopyToClipboard: true,
				transcriptionCopyToClipboard: true,
			}),
		).toBe('none');
	});
});

describe('compact 276px overlay fallback labels', () => {
	const makeOutcome = (
		status: PasteOutcome['status'],
		reason: PasteOutcome['reason'],
	): PasteOutcome => ({
		sessionId: 'paste-1',
		status,
		reason,
		targetHwnd: 1234,
		targetPid: 5678,
		targetProcessName: 'Code.exe',
		verdictMs: 42,
		lateReadWatching: false,
		timestampMs: Date.now(),
	});

	test('all labels fit within <= 10 characters and reflect paste status accurately', () => {
		const cases = [
			resolveOverlayFeedback(
				{
					copied: false,
					pasteOutcome: makeOutcome('pasted', 'render_format'),
					enterSimulated: false,
				},
				false,
			),
			resolveOverlayFeedback(
				{
					copied: false,
					pasteOutcome: makeOutcome('pasted', 'render_format'),
					enterSimulated: false,
				},
				true,
			),
			resolveOverlayFeedback(
				{
					copied: true,
					pasteOutcome: makeOutcome('kept_on_clipboard', 'uipi_blocked'),
					enterSimulated: false,
				},
				false,
			),
			resolveOverlayFeedback(
				{
					copied: true,
					pasteOutcome: makeOutcome('kept_on_clipboard', 'not_read'),
					enterSimulated: false,
				},
				false,
			),
			resolveOverlayFeedback(
				{
					copied: true,
					pasteOutcome: makeOutcome('not_posted', 'send_input_failed'),
					enterSimulated: false,
				},
				false,
			),
		];

		expect(cases[0]!.label).toBe('已粘贴');
		expect(cases[1]!.label).toBe('润色异常，贴入原文');
		expect(cases[2]!.label).toBe('管理员窗口，已复制');
		expect(cases[3]!.label).toBe('未能粘贴，已复制');
		expect(cases[4]!.label).toBe('粘贴失败，已复制');

		for (const c of cases) {
			expect(c.label.length).toBeLessThanOrEqual(10);
		}
	});
});

describe('paste-events: emission, dedup, isolation & late-read upgrade', () => {
	test('isPasteSuccessfulStatus gates Enter and PasteCompletedEvent strictly', () => {
		expect(isPasteSuccessfulStatus('pasted')).toBe(true);
		expect(isPasteSuccessfulStatus('pasted_unverified')).toBe(true);
		expect(isPasteSuccessfulStatus('kept_on_clipboard')).toBe(false);
		expect(isPasteSuccessfulStatus('not_posted')).toBe(false);
	});

	test('deduplicates by sessionId and isolates failing listeners', () => {
		const received: PasteCompletedEvent[] = [];
		subscribePasteCompleted(() => {
			throw new Error('boom in listener');
		});
		const unsub = subscribePasteCompleted((e) => received.push(e));

		const base: PasteCompletedEvent = {
			sessionId: 'paste-42',
			text: 'hello world',
			rawTranscript: 'hello world',
			recordingId: 'rec-1',
			source: 'transformation',
			status: 'pasted',
			reason: 'render_format',
			lateRead: false,
			enterSimulated: true,
			targetHwnd: 1001,
			targetPid: 2002,
			targetProcessName: 'notepad.exe',
			timestampMs: 1700000000000,
		};

		emitPasteCompleted(base);
		emitPasteCompleted(base); // duplicate sessionId ignored

		expect(received).toHaveLength(1);
		expect(received[0]!.enterSimulated).toBe(true);
		unsub();
	});

	test('late-read recovery dismisses toast, triggers sequence-gated overlay callback, and emits PasteCompletedEvent once', () => {
		const received: PasteCompletedEvent[] = [];
		let toastDismissed = false;
		let overlayUpgraded = false;
		subscribePasteCompleted((e) => received.push(e));

		registerLateReadWatch('paste-99', {
			text: '慢应用粘贴测试',
			rawTranscript: '慢应用粘贴测试',
			recordingId: 'rec-99',
			source: 'transcription',
			activeApp: 'feishu',
			onLateRead: () => {
				toastDismissed = true;
			},
		});
		attachLateReadOverlayHandler('paste-99', () => {
			overlayUpgraded = true;
		});

		const handled = handlePasteLateRead({
			sessionId: 'paste-99',
			targetHwnd: 777,
			targetPid: 888,
			targetProcessName: 'Feishu.exe',
			elapsedMs: 1450,
			timestampMs: 1700000001450,
		});

		expect(handled).toBe(true);
		expect(toastDismissed).toBe(true);
		expect(overlayUpgraded).toBe(true);
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			sessionId: 'paste-99',
			status: 'pasted',
			reason: 'late_read',
			lateRead: true,
			enterSimulated: false,
			targetHwnd: 777,
			targetPid: 888,
			targetProcessName: 'Feishu.exe',
		});

		// Second identical late-read payload is ignored
		expect(
			handlePasteLateRead({
				sessionId: 'paste-99',
				targetHwnd: 777,
				targetPid: 888,
				targetProcessName: 'Feishu.exe',
				elapsedMs: 1500,
				timestampMs: 1700000001500,
			}),
		).toBe(false);
		expect(received).toHaveLength(1);
	});
});
