/**
 * Shared post-paste event contract and late-read Tauri bridge (Track 1: `paste-guard`).
 *
 * Track 4 (`lexicon-loop`) subscribes via `subscribePasteCompleted` without
 * coupling to Track 1 internals.
 */

import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type PasteStatus =
	| 'pasted'
	| 'pasted_unverified'
	| 'kept_on_clipboard'
	| 'not_posted';

export type PasteReason =
	| 'render_format'
	| 'late_read'
	| 'early_read_by_monitor'
	| 'verification_disabled'
	| 'platform_unverified'
	| 'not_read'
	| 'app_not_responding'
	| 'uipi_blocked'
	| 'no_foreground_window'
	| 'send_input_failed'
	| 'clipboard_preempted'
	| 'clipboard_error';

export interface PasteOutcome {
	sessionId: string;
	status: PasteStatus;
	reason: PasteReason;
	targetHwnd: number | null;
	targetPid: number | null;
	targetProcessName: string | null;
	verdictMs: number;
	lateReadWatching: boolean;
	timestampMs: number;
}

export interface PasteLateReadPayload {
	sessionId: string;
	targetHwnd: number | null;
	targetPid: number | null;
	targetProcessName: string | null;
	elapsedMs: number;
	timestampMs: number;
}

export type PasteSource =
	| 'transcription'
	| 'transformation'
	| 'transformation_fallback'
	| 'clipboard_transform';

export interface PasteCompletedEvent {
	sessionId: string;
	/** Exact text delivered to the target app (matches clipboard UTF-16LE verbatim). */
	text: string;
	/** Raw ASR transcript prior to transformation, when available. */
	rawTranscript?: string;
	recordingId: string | null;
	source: PasteSource;
	/** Only 'pasted' or 'pasted_unverified' are emitted here — never unconsumed fallbacks. */
	status: 'pasted' | 'pasted_unverified';
	reason: PasteOutcome['reason'];
	/** True when upgraded asynchronously via the 3s "paste:late-read" recovery window. */
	lateRead: boolean;
	/** True iff simulateEnterKeystroke was executed after paste succeeded (Track 4 skips edit watch when true). */
	enterSimulated: boolean;
	/** Target Win32 HWND (as integer) and PID captured right before Ctrl+V for Track 4 UIA watcher. */
	targetHwnd: number | null;
	targetPid: number | null;
	targetProcessName: string | null;
	/** Optional app label/tier passed through from Track 2 if available. */
	activeApp?: string | null;
	timestampMs: number;
}

export type DeliveryOutcome = {
	copied: boolean;
	pasteOutcome: PasteOutcome | null;
	enterSimulated: boolean;
};

export type DeliveryPlan = {
	shouldCopyBeforePaste: boolean;
	shouldWriteToCursor: boolean;
	restoreClipboard: boolean;
};

/**
 * Reconciles `copyToClipboardOnSuccess`, `writeToCursorOnSuccess`, and
 * `paste.restoreClipboard` so pre-paste `copyToClipboard` NEVER clobbers
 * the user's original clipboard before `writeToCursor` snapshots it.
 */
export function resolveDeliveryPlan(params: {
	copyToClipboardOnSuccess: boolean;
	writeToCursorOnSuccess: boolean;
	restoreClipboard: boolean;
}): DeliveryPlan {
	if (params.writeToCursorOnSuccess) {
		return {
			shouldCopyBeforePaste: false,
			shouldWriteToCursor: true,
			restoreClipboard: params.restoreClipboard,
		};
	}
	return {
		shouldCopyBeforePaste: params.copyToClipboardOnSuccess,
		shouldWriteToCursor: false,
		restoreClipboard: false,
	};
}

/**
 * Single terminal delivery rule (#19): when an active Transformation will run and
 * either `transformation.writeToCursorOnSuccess` is enabled or
 * `transcription.writeToCursorOnSuccess` is disabled, skip stage-1
 * `deliverTranscriptionResult` so stage-1 `copyToClipboard(raw)` never overwrites
 * the pre-dictation clipboard before stage-2 paste snapshots it.
 */
export function shouldDeferTranscriptionDelivery(params: {
	hasActiveTransformation: boolean;
	transcriptionWriteToCursor: boolean;
	transformationWriteToCursor: boolean;
}): boolean {
	return (
		params.hasActiveTransformation &&
		(params.transformationWriteToCursor || !params.transcriptionWriteToCursor)
	);
}

export type TransformationFailureFallbackAction = 'paste' | 'copy' | 'none';

/**
 * Determines raw-transcript fallback action when an active Transformation fails
 * after stage-1 delivery was deferred (#44 MF-1).
 */
export function resolveTransformationFailureFallbackPlan(params: {
	deferredStage1Delivery: boolean;
	fallbackPasteRawOnError: boolean;
	transformationWriteToCursor: boolean;
	transformationCopyToClipboard: boolean;
	transcriptionCopyToClipboard: boolean;
}): TransformationFailureFallbackAction {
	if (!params.deferredStage1Delivery) {
		return 'none';
	}
	if (params.fallbackPasteRawOnError && params.transformationWriteToCursor) {
		return 'paste';
	}
	if (
		params.transformationCopyToClipboard ||
		params.transcriptionCopyToClipboard
	) {
		return 'copy';
	}
	return 'none';
}

export type OverlayFeedback = {
	phase: 'done' | 'empty' | 'error';
	label: string;
	autoHideMs: number;
};

/**
 * Maps a `DeliveryOutcome` (+ optional guardrail fallback flag) to a compact
 * overlay cue (`<= 10` CJK characters so it never clips inside the `276px` pill).
 */
export function resolveOverlayFeedback(
	outcome: DeliveryOutcome,
	guardFallback = false,
): OverlayFeedback {
	const paste = outcome.pasteOutcome;
	if (!paste) {
		return {
			phase: 'done',
			label: guardFallback
				? outcome.copied
					? '润色异常，已复制'
					: '润色异常，保留原文'
				: outcome.copied
					? '已复制'
					: '已完成',
			autoHideMs: guardFallback ? 2200 : 900,
		};
	}

	if (isPasteSuccessfulStatus(paste.status)) {
		return {
			phase: 'done',
			label: guardFallback ? '润色异常，贴入原文' : '已粘贴',
			autoHideMs: guardFallback ? 2200 : 900,
		};
	}

	if (paste.status === 'kept_on_clipboard') {
		if (paste.reason === 'uipi_blocked') {
			return {
				phase: 'empty',
				label: '管理员窗口，已复制',
				autoHideMs: 3200,
			};
		}
		return {
			phase: 'empty',
			label: guardFallback ? '润色异常，已复制' : '未能粘贴，已复制',
			autoHideMs: 3200,
		};
	}

	return {
		phase: 'error',
		label: '粘贴失败，已复制',
		autoHideMs: 2800,
	};
}

export function isPasteSuccessfulStatus(
	status: PasteStatus,
): status is 'pasted' | 'pasted_unverified' {
	return status === 'pasted' || status === 'pasted_unverified';
}

type PasteCompletedListener = (event: PasteCompletedEvent) => void;

type LateReadRegistration = {
	text: string;
	rawTranscript?: string;
	recordingId: string | null;
	source: PasteSource;
	activeApp?: string | null;
	onLateRead?: (payload: PasteLateReadPayload) => void;
	onOverlayLateRead?: () => void;
	timer: ReturnType<typeof setTimeout>;
};

const MAX_DEDUP_SESSIONS = 128;
const LATE_READ_ENTRY_TTL_MS = 10_000;

const listeners = new Set<PasteCompletedListener>();
const emittedSessionIds: string[] = [];
const emittedSessionSet = new Set<string>();
const pendingLateReads = new Map<string, LateReadRegistration>();

let lateReadBridgePromise: Promise<UnlistenFn | null> | null = null;

function rememberEmittedSession(sessionId: string): boolean {
	if (!sessionId) return true;
	if (emittedSessionSet.has(sessionId)) {
		return false;
	}
	emittedSessionSet.add(sessionId);
	emittedSessionIds.push(sessionId);
	while (emittedSessionIds.length > MAX_DEDUP_SESSIONS) {
		const evicted = emittedSessionIds.shift();
		if (evicted) emittedSessionSet.delete(evicted);
	}
	return true;
}

export function subscribePasteCompleted(
	listener: PasteCompletedListener,
): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function emitPasteCompleted(event: PasteCompletedEvent): void {
	if (!rememberEmittedSession(event.sessionId)) {
		return;
	}
	for (const listener of listeners) {
		try {
			listener(event);
		} catch (error) {
			console.warn('[paste-events] listener error:', error);
		}
	}
}

export function registerLateReadWatch(
	sessionId: string,
	registration: Omit<LateReadRegistration, 'timer' | 'onOverlayLateRead'>,
): void {
	const existing = pendingLateReads.get(sessionId);
	if (existing) {
		clearTimeout(existing.timer);
	}
	const timer = setTimeout(() => {
		pendingLateReads.delete(sessionId);
	}, LATE_READ_ENTRY_TTL_MS);
	pendingLateReads.set(sessionId, { ...registration, timer });
}

/**
 * Attaches a sequence-gated overlay callback to an active late-read watch right after
 * `actions.ts` displays the fallback overlay label.
 */
export function attachLateReadOverlayHandler(
	sessionId: string,
	onOverlayLateRead: () => void,
): void {
	const entry = pendingLateReads.get(sessionId);
	if (entry) {
		entry.onOverlayLateRead = onOverlayLateRead;
	}
}

export function handlePasteLateRead(payload: PasteLateReadPayload): boolean {
	const entry = pendingLateReads.get(payload.sessionId);
	if (!entry) {
		return false;
	}
	clearTimeout(entry.timer);
	pendingLateReads.delete(payload.sessionId);

	try {
		entry.onLateRead?.(payload);
	} catch (error) {
		console.warn('[paste-events] onLateRead callback error:', error);
	}

	try {
		entry.onOverlayLateRead?.();
	} catch (error) {
		console.warn('[paste-events] onOverlayLateRead callback error:', error);
	}

	emitPasteCompleted({
		sessionId: payload.sessionId,
		text: entry.text,
		rawTranscript: entry.rawTranscript,
		recordingId: entry.recordingId,
		source: entry.source,
		status: 'pasted',
		reason: 'late_read',
		lateRead: true,
		enterSimulated: false,
		targetHwnd: payload.targetHwnd,
		targetPid: payload.targetPid,
		targetProcessName: payload.targetProcessName,
		activeApp: entry.activeApp,
		timestampMs: payload.timestampMs,
	});
	return true;
}

/**
 * Lazily subscribes to Tauri's `"paste:late-read"` event on desktop.
 * Safe to invoke repeatedly; attaches at most one listener.
 */
export function ensurePasteLateReadBridge(): void {
	if (
		typeof window === 'undefined' ||
		!window.__TAURI_INTERNALS__ ||
		lateReadBridgePromise
	) {
		return;
	}
	lateReadBridgePromise = listen<PasteLateReadPayload>(
		'paste:late-read',
		(event) => {
			if (event.payload) {
				handlePasteLateRead(event.payload);
			}
		},
	).catch((err) => {
		console.warn('[paste-events] failed to listen for paste:late-read:', err);
		lateReadBridgePromise = null;
		return null;
	});
}

/** Test-only reset helper. */
export function resetPasteEventsForTests(): void {
	listeners.clear();
	emittedSessionIds.length = 0;
	emittedSessionSet.clear();
	for (const entry of pendingLateReads.values()) {
		clearTimeout(entry.timer);
	}
	pendingLateReads.clear();
}
