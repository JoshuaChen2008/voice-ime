import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { queryClient } from '$lib/query/client';
import { services } from '$lib/services';
import type { AppliedAutoRule } from '$lib/services/isomorphic/dictionary/autoApply';
import {
	resolveDictionarySettings,
	type DictionarySettings,
} from '$lib/services/isomorphic/dictionary/schema';
import {
	subscribePasteCompleted,
	type PasteCompletedEvent,
} from '$lib/services/isomorphic/text/paste-events';
import {
	lastDictation,
	peekAppliedAutoRules,
} from '$lib/stores/last-dictation.svelte';

export type LexiconHttpStatus = {
	state: 'stopped' | 'listening' | 'error';
	port: number;
	lastError: string | null;
};

type AgentLearnBridgeRequest = {
	requestId: number;
	wrong: string;
	right: string;
	category?: string | null;
	note?: string | null;
	force?: boolean;
};

type PostPasteRevisionEvent = {
	pasteId: string;
	original: string;
	edited: string;
	targetProcessName?: string | null;
	recordingId?: string | null;
	appliedAutoRules?: AppliedAutoRule[];
};

const isDesktop = () =>
	typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);

export async function syncLexiconConfig(
	settings?: Partial<DictionarySettings>,
): Promise<LexiconHttpStatus | null> {
	if (!isDesktop()) return null;
	const resolved = resolveDictionarySettings(settings);
	try {
		return await invoke<LexiconHttpStatus>('lexicon_set_config', {
			config: {
				agentWritebackEnabled: resolved.agentWritebackEnabled,
				agentWritebackPort: resolved.agentWritebackPort,
				agentWritebackToken: resolved.agentWritebackToken,
				autoLearnFromEdits: resolved.autoLearnFromEdits,
			},
		});
	} catch (error) {
		console.warn('[lexicon-bridge] lexicon_set_config failed:', error);
		return null;
	}
}

export async function getLexiconHttpStatus(): Promise<LexiconHttpStatus | null> {
	if (!isDesktop()) return null;
	try {
		return await invoke<LexiconHttpStatus>('lexicon_get_http_status');
	} catch (error) {
		console.warn('[lexicon-bridge] lexicon_get_http_status failed:', error);
		return null;
	}
}

export async function finalizePendingEditObservation(): Promise<void> {
	if (!isDesktop()) return;
	try {
		await invoke('lexicon_observer_finalize_now');
	} catch {
		// Non-blocking best effort.
	}
}

export async function cancelPendingEditObservation(): Promise<void> {
	if (!isDesktop()) return;
	try {
		await invoke('lexicon_observer_cancel');
	} catch {
		// Non-blocking best effort.
	}
}

function handlePasteCompleted(event: PasteCompletedEvent) {
	if (event.source === 'clipboard_transform') return;

	const appliedAutoRules = peekAppliedAutoRules(event.recordingId);
	lastDictation.record({
		rawText: event.rawTranscript ?? event.text,
		deliveredText: event.text,
		targetProcessName: event.targetProcessName,
		recordingId: event.recordingId,
		appliedAutoRules,
	});

	if (!isDesktop()) return;
	if (event.enterSimulated) return;

	const cached = services.dictionary.getCachedStore();
	const resolved = resolveDictionarySettings(cached?.settings);
	if (!resolved.autoLearnFromEdits) return;
	if (!event.targetHwnd || !event.targetPid) return;

	const eligibleStatus =
		event.status === 'pasted' ||
		(event.status === 'pasted_unverified' &&
			(event.reason === 'early_read_by_monitor' ||
				event.reason === 'verification_disabled'));
	if (!eligibleStatus) return;

	void invoke('lexicon_observer_start', {
		request: {
			pasteId: event.sessionId,
			pastedText: event.text,
			targetHwnd: event.targetHwnd,
			targetPid: event.targetPid,
			targetProcessName: event.targetProcessName,
			recordingId: event.recordingId,
			appliedAutoRules,
		},
	}).catch((err) => {
		console.debug('[lexicon-bridge] observer start skipped:', err);
	});
}

/**
 * Mount once inside `AppLayout.svelte` (`onMount`).
 * Eagerly loads `DictionaryStore` -> syncs Rust loopback HTTP & observer config
 * so `--autostart` minimized-to-tray sessions start `127.0.0.1:8179` immediately
 * and warm `services.dictionary.getCachedStore()` for Track 3's 0ms hotkey lookup.
 */
export async function initLexiconBridge(): Promise<() => void> {
	const unsubscribePaste = subscribePasteCompleted(handlePasteCompleted);
	if (!isDesktop()) {
		return () => {
			unsubscribePaste();
		};
	}

	let disposed = false;
	const unlisteners: UnlistenFn[] = [];

	const unlistenAgent = await listen<AgentLearnBridgeRequest>(
		'lexicon:agent-learn-request',
		async ({ payload }) => {
			const result = await services.dictionary.learnFromAgent({
				wrong: payload.wrong,
				right: payload.right,
				category: payload.category,
				note: payload.note,
				force: payload.force,
			});

			let statusCode = 200;
			let bodyJson: string;
			if (result.error) {
				statusCode = 500;
				bodyJson = JSON.stringify({
					ok: false,
					status: 'error',
					error: result.error.message,
				});
			} else if (result.data.status === 'rejected') {
				statusCode = 422;
				bodyJson = JSON.stringify(result.data);
			} else {
				statusCode = 200;
				bodyJson = JSON.stringify(result.data);
				if (result.data.status === 'learned') {
					void queryClient.invalidateQueries({ queryKey: ['dictionary'] });
				}
			}

			try {
				await invoke('lexicon_agent_learn_reply', {
					reply: {
						requestId: payload.requestId,
						statusCode,
						bodyJson,
					},
				});
			} catch (err) {
				console.warn('[lexicon-bridge] agent reply failed:', err);
			}
		},
	);
	unlisteners.push(unlistenAgent);

	const unlistenRevision = await listen<PostPasteRevisionEvent>(
		'lexicon:post-paste-revision',
		async ({ payload }) => {
			const result = await services.dictionary.observeUserEdit({
				original: payload.original,
				edited: payload.edited,
				targetApp: payload.targetProcessName ?? null,
				appliedAutoRules: payload.appliedAutoRules ?? [],
				mode: 'strict',
				kind: 'user_edit',
			});
			if (
				!result.error &&
				(result.data.learnedCount > 0 || result.data.rejectionCount > 0)
			) {
				void queryClient.invalidateQueries({ queryKey: ['dictionary'] });
			}
		},
	);
	unlisteners.push(unlistenRevision);

	// Eagerly load store for tray autostart + warm 0ms cache before opening bridge.
	const loaded = await services.dictionary.load();
	if (!disposed) {
		await syncLexiconConfig(loaded.data?.settings);
		await invoke('lexicon_bridge_ready', { ready: true }).catch(() => {});
	}

	return () => {
		disposed = true;
		unsubscribePaste();
		for (const unlisten of unlisteners) {
			try {
				unlisten();
			} catch {
				// Ignore cleanup errors.
			}
		}
		void invoke('lexicon_bridge_ready', { ready: false }).catch(() => {});
	};
}
