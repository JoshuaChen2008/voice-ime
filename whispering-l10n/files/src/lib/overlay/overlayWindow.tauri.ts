import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type OverlayPhase =
	| 'idle'
	| 'closing'
	| 'preparing'
	| 'recording'
	| 'transcribing'
	| 'transforming'
	| 'done'
	| 'empty'
	| 'error';

interface OverlayStateOptions {
	label?: string;
	startedAt?: number;
	autoHideMs?: number;
}

interface StoredOverlayState {
	phase: OverlayPhase;
	label: string | null;
	startedAt: number | null;
	interactive: boolean;
}

const COLD_START_HINT_MS = 1200;
const CLOSE_ANIMATION_MS = 150;

let sequence = 0;
let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
let coldStartTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;

let currentState: StoredOverlayState = {
	phase: 'idle',
	label: null,
	startedAt: null,
	interactive: false,
};

function isDesktop(): boolean {
	return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

function clearTimers(): void {
	if (autoHideTimer) {
		clearTimeout(autoHideTimer);
		autoHideTimer = null;
	}
	if (coldStartTimer) {
		clearTimeout(coldStartTimer);
		coldStartTimer = null;
	}
	if (closeTimer) {
		clearTimeout(closeTimer);
		closeTimer = null;
	}
}

function pushToNative(state: StoredOverlayState): void {
	if (!isDesktop()) return;
	invoke('overlay_set_state', {
		phase: state.phase,
		label: state.label,
		startedAt: state.startedAt,
		interactive: state.interactive,
	}).catch((err) => {
		console.warn('[overlay] failed to update state:', err);
	});
}

export function setOverlayState(
	phase: Exclude<OverlayPhase, 'closing'>,
	options: OverlayStateOptions = {},
): void {
	if (!isDesktop()) return;

	const seq = ++sequence;
	clearTimers();

	if (phase === 'idle') {
		if (currentState.phase === 'idle') return;
		currentState = {
			phase: 'closing',
			label: currentState.label,
			startedAt: null,
			interactive: false,
		};
		pushToNative(currentState);
		closeTimer = setTimeout(() => {
			if (seq !== sequence) return;
			currentState = {
				phase: 'idle',
				label: null,
				startedAt: null,
				interactive: false,
			};
			pushToNative(currentState);
		}, CLOSE_ANIMATION_MS);
		return;
	}

	const next: StoredOverlayState = {
		phase,
		label: options.label ?? null,
		startedAt: options.startedAt ?? null,
		interactive: phase === 'recording',
	};
	currentState = next;
	pushToNative(next);

	if (phase === 'transcribing' && !options.label) {
		coldStartTimer = setTimeout(() => {
			if (seq !== sequence || currentState.phase !== 'transcribing') return;
			currentState = { ...currentState, label: '加载模型中' };
			pushToNative(currentState);
		}, COLD_START_HINT_MS);
	}

	if (options.autoHideMs && options.autoHideMs > 0) {
		autoHideTimer = setTimeout(() => {
			if (seq !== sequence) return;
			setOverlayState('idle');
		}, options.autoHideMs);
	}
}

export async function initOverlayListeners(handlers: {
	onStop: () => void;
	onCancel: () => void;
}): Promise<() => void> {
	if (!isDesktop()) return () => {};

	const unlisteners: UnlistenFn[] = [];

	unlisteners.push(
		await listen<{ action: 'stop' | 'cancel' }>('overlay:action', (event) => {
			if (event.payload?.action === 'stop') {
				handlers.onStop();
			} else if (event.payload?.action === 'cancel') {
				handlers.onCancel();
			}
		}),
	);

	unlisteners.push(
		await listen('overlay:ready', () => {
			if (currentState.phase !== 'idle') {
				pushToNative(currentState);
			}
		}),
	);

	return () => {
		for (const unlisten of unlisteners) {
			unlisten();
		}
	};
}
