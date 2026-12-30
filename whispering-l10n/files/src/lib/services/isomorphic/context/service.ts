import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { classifyWindowsApp } from './app-classifier';
import { extractContextTerms } from './term-extractor';
import type { InlineEditContext, RecordingContextSnapshot } from './types';

type RawForegroundSnapshot = {
	targetHwnd: number;
	targetPid: number;
	effectivePid: number;
	isSelfWindow: boolean;
	isSensitiveApp: boolean;
	isElevatedTarget: boolean | null;
	processName: string | null;
	windowClass: string | null;
	windowTitle: string | null;
	tier1Ms: number;
};

type RawBeginCaptureResult = {
	captureId: string;
	capturedAtMs: number;
	foreground: RawForegroundSnapshot;
};

type RawFinishCaptureResult = {
	captureId: string;
	capturedAtMs: number;
	foreground: RawForegroundSnapshot;
	inlineEditContext: InlineEditContext | null;
	screenText: string | null;
	diagnostics: RecordingContextSnapshot['diagnostics'];
};

export type OcrReadyEvent = {
	captureId: string;
	screenText: string;
	language: string | null;
	elapsedMs: number;
};

export type ContextCapabilities = {
	ocr: {
		available: boolean;
		preferredLanguage: string | null;
		availableLanguages: string[];
	};
};

export type BeginCaptureParams = {
	captureForeground: boolean;
	ocrEnabled: boolean;
	uiaEnabled: boolean;
	excludeProcessNames: string[];
	blocklist?: readonly string[];
};

export type ActiveContextCapture = {
	captureId: string;
	tier1Snapshot: RecordingContextSnapshot;
};

function isDesktop(): boolean {
	return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export function parseExcludedProcessNames(raw: string): string[] {
	return raw
		.split(/[,，;\r\n]+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

function buildSnapshot(params: {
	captureId: string;
	capturedAtMs: number;
	foreground: RawForegroundSnapshot;
	inlineEditContext: InlineEditContext | null;
	screenText: string | null;
	diagnostics: RecordingContextSnapshot['diagnostics'];
	blocklist?: readonly string[];
}): RecordingContextSnapshot {
	const { foreground, inlineEditContext, screenText } = params;
	const { appTier, activeApp } = classifyWindowsApp(
		foreground.processName,
		foreground.windowTitle,
		foreground.isSelfWindow,
	);
	const inlineText = inlineEditContext
		? [
				inlineEditContext.before,
				inlineEditContext.selected,
				inlineEditContext.after,
			]
				.filter(Boolean)
				.join(' ')
		: null;

	const contextTerms = extractContextTerms(
		{
			windowTitle: foreground.windowTitle,
			inlineText,
			screenText,
		},
		{ limit: 150, blocklist: params.blocklist },
	);

	return {
		captureId: params.captureId,
		capturedAtMs: params.capturedAtMs,
		targetHwnd: foreground.targetHwnd,
		targetPid: foreground.targetPid,
		effectivePid: foreground.effectivePid,
		isSelfWindow: foreground.isSelfWindow,
		isSensitiveApp: foreground.isSensitiveApp,
		isElevatedTarget: foreground.isElevatedTarget ?? undefined,
		activeApp,
		processName: foreground.processName,
		windowClass: foreground.windowClass,
		windowTitle: foreground.windowTitle,
		appTier,
		inlineEditContext,
		screenText,
		contextTerms,
		asrContextVocabulary: contextTerms.slice(0, 24),
		diagnostics: params.diagnostics,
	};
}

export function createContextService() {
	return {
		async beginCapture(
			params: BeginCaptureParams,
		): Promise<ActiveContextCapture | null> {
			if (!isDesktop()) return null;
			try {
				const raw = await invoke<RawBeginCaptureResult>(
					'context_begin_capture',
					{
						options: {
							captureForeground: params.captureForeground,
							ocrEnabled: params.ocrEnabled,
							uiaEnabled: params.uiaEnabled,
							excludeProcessNames: params.excludeProcessNames,
						},
					},
				);
				const tier1Snapshot = buildSnapshot({
					captureId: raw.captureId,
					capturedAtMs: raw.capturedAtMs,
					foreground: raw.foreground,
					inlineEditContext: null,
					screenText: null,
					diagnostics: {
						tier1Ms: raw.foreground.tier1Ms,
						uiaMs: null,
						uiaStatus: params.uiaEnabled ? 'ok' : 'disabled',
						ocrMs: null,
						ocrStatus: params.ocrEnabled ? 'ok' : 'disabled',
						ocrLanguage: null,
					},
					blocklist: params.blocklist,
				});
				return { captureId: raw.captureId, tier1Snapshot };
			} catch (error) {
				console.warn('[context] beginCapture failed:', error);
				return null;
			}
		},

		async peekCapture(
			captureId: string,
			options: { blocklist?: readonly string[] } = {},
		): Promise<RecordingContextSnapshot | null> {
			if (!isDesktop()) return null;
			try {
				const raw = await invoke<RawFinishCaptureResult | null>(
					'context_peek_capture',
					{ captureId },
				);
				if (!raw) return null;
				return buildSnapshot({
					captureId: raw.captureId,
					capturedAtMs: raw.capturedAtMs,
					foreground: raw.foreground,
					inlineEditContext: raw.inlineEditContext,
					screenText: raw.screenText,
					diagnostics: raw.diagnostics,
					blocklist: options.blocklist,
				});
			} catch {
				return null;
			}
		},

		async finishCapture(
			captureId: string,
			options: { graceMs: number; blocklist?: readonly string[] },
		): Promise<RecordingContextSnapshot | null> {
			if (!isDesktop()) return null;
			try {
				const raw = await invoke<RawFinishCaptureResult | null>(
					'context_finish_capture',
					{
						captureId,
						graceMs: Math.max(0, Math.round(options.graceMs)),
					},
				);
				if (!raw) return null;
				return buildSnapshot({
					captureId: raw.captureId,
					capturedAtMs: raw.capturedAtMs,
					foreground: raw.foreground,
					inlineEditContext: raw.inlineEditContext,
					screenText: raw.screenText,
					diagnostics: raw.diagnostics,
					blocklist: options.blocklist,
				});
			} catch (error) {
				console.warn('[context] finishCapture failed:', error);
				return null;
			}
		},

		async cancelCapture(captureId: string): Promise<void> {
			if (!isDesktop()) return;
			try {
				await invoke<void>('context_cancel_capture', { captureId });
			} catch {
				// Best-effort cleanup
			}
		},

		async getCapabilities(): Promise<ContextCapabilities> {
			if (!isDesktop()) {
				return {
					ocr: {
						available: false,
						preferredLanguage: null,
						availableLanguages: [],
					},
				};
			}
			try {
				return await invoke<ContextCapabilities>('context_get_capabilities');
			} catch {
				return {
					ocr: {
						available: false,
						preferredLanguage: null,
						availableLanguages: [],
					},
				};
			}
		},

		async listenOcrReady(
			handler: (payload: OcrReadyEvent) => void,
		): Promise<UnlistenFn> {
			if (!isDesktop()) return () => {};
			return await listen<OcrReadyEvent>('context:ocr-ready', (event) => {
				if (event.payload?.captureId && event.payload?.screenText) {
					handler(event.payload);
				}
			});
		},
	};
}

export type ContextService = ReturnType<typeof createContextService>;
export const ContextServiceLive = createContextService();
