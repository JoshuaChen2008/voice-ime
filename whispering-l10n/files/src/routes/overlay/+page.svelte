<script lang="ts">
	import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
	import { onDestroy, onMount } from 'svelte';

	type Phase =
		| 'idle'
		| 'closing'
		| 'preparing'
		| 'recording'
		| 'transcribing'
		| 'transforming'
		| 'done'
		| 'empty'
		| 'error';

	interface OverlayStatePayload {
		phase: Phase;
		label?: string | null;
		startedAt?: number | null;
		interactive?: boolean;
		livePreview?: boolean;
		sessionId?: string | null;
	}

	interface OverlayLevelPayload {
		rms: number;
	}

	interface OverlayLiveTextPayload {
		sessionId?: string | null;
		text: string;
	}

	const BAR_COUNT = 11;
	const HALF = Math.floor(BAR_COUNT / 2);
	const ENVELOPE = [0.4, 0.54, 0.7, 0.86, 0.96, 1.0, 0.96, 0.86, 0.7, 0.54, 0.4];
	const LOW_RMS_THRESHOLD = 0.0045;
	const LOW_RMS_DELAY_MS = 2200;

	let phase = $state<Phase>('idle');
	let label = $state<string>('');
	let startedAt = $state<number | null>(null);
	let elapsedSec = $state<number>(0);
	let lowVolume = $state<boolean>(false);
	let actionLocked = $state<boolean>(false);
	let bars = $state<number[]>(Array(BAR_COUNT).fill(0));
	let livePreviewEnabled = $state<boolean>(false);
	let activeSessionId = $state<string | null>(null);
	let liveText = $state<string>('');
	let previewEl = $state<HTMLDivElement | null>(null);

	let targetLevel = 0;
	let smoothedLevel = 0;
	let maxRmsInSession = 0;
	let history = new Array<number>(HALF + 1).fill(0);
	let lastHistoryPush = 0;
	let rafId: number | null = null;
	let unlistenState: UnlistenFn | null = null;
	let unlistenLevel: UnlistenFn | null = null;
	let unlistenLiveText: UnlistenFn | null = null;

	function rmsToLevel(rms: number): number {
		if (rms <= 1e-5) return 0;
		const db = 20 * Math.log10(rms);
		// Map [-54 dBFS, -12 dBFS] -> [0, 1] so soft condenser mics still visibly animate.
		const norm = Math.max(0, Math.min(1, (db + 54) / 42));
		return Math.pow(norm, 0.85);
	}

	function formatElapsed(sec: number): string {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return `${m}:${s < 10 ? '0' : ''}${s}`;
	}

	function stopAnimation(): void {
		if (rafId !== null) {
			cancelAnimationFrame(rafId);
			rafId = null;
		}
	}

	function startAnimation(): void {
		stopAnimation();
		const tick = (now: number) => {
			if (phase !== 'recording') {
				rafId = null;
				return;
			}
			// Fast attack, smooth release
			const alpha = targetLevel > smoothedLevel ? 0.55 : 0.16;
			smoothedLevel += (targetLevel - smoothedLevel) * alpha;
			if (smoothedLevel < 0.005) smoothedLevel = 0;
			targetLevel *= 0.88;

			if (now - lastHistoryPush >= 42) {
				lastHistoryPush = now;
				history.pop();
				history.unshift(smoothedLevel);
			}

			const nextBars = new Array<number>(BAR_COUNT);
			for (let i = 0; i < BAR_COUNT; i++) {
				const dist = Math.abs(i - HALF);
				const v = history[dist] ?? 0;
				// Tiny organic idle breathing when essentially silent so user knows mic is live
				const idle = v < 0.03 ? 0.04 + 0.025 * Math.sin(now * 0.005 + i * 0.7) : 0;
				nextBars[i] = Math.min(1, Math.max(idle, v * (ENVELOPE[i] ?? 1)));
			}
			bars = nextBars;

			if (startedAt !== null) {
				const diff = Math.max(0, Date.now() - startedAt);
				const sec = Math.floor(diff / 1000);
				if (sec !== elapsedSec) elapsedSec = sec;
				lowVolume = diff >= LOW_RMS_DELAY_MS && maxRmsInSession < LOW_RMS_THRESHOLD;
			}

			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
	}

	function applyState(payload: OverlayStatePayload): void {
		const prev = phase;
		phase = payload.phase;
		label = payload.label ?? '';
		if (payload.livePreview !== undefined) {
			livePreviewEnabled = payload.livePreview;
		}
		if (payload.sessionId !== undefined) {
			if (payload.sessionId !== activeSessionId) {
				activeSessionId = payload.sessionId;
				if (payload.phase === 'preparing' || payload.phase === 'recording') {
					liveText = '';
				}
			}
		}

		if (payload.phase === 'recording') {
			if (prev !== 'recording') {
				startedAt = payload.startedAt ?? Date.now();
				elapsedSec = 0;
				maxRmsInSession = 0;
				lowVolume = false;
				targetLevel = 0;
				smoothedLevel = 0;
				history = new Array<number>(HALF + 1).fill(0);
				bars = Array(BAR_COUNT).fill(0.05);
				actionLocked = false;
				startAnimation();
			} else if (payload.startedAt) {
				startedAt = payload.startedAt;
			}
		} else {
			stopAnimation();
			if (
				payload.phase === 'idle' ||
				payload.phase === 'closing' ||
				payload.phase === 'done' ||
				payload.phase === 'empty' ||
				payload.phase === 'error'
			) {
				startedAt = null;
				lowVolume = false;
				actionLocked = false;
				liveText = '';
				if (payload.phase === 'idle') {
					activeSessionId = null;
				}
			}
		}
	}

	function preventFocus(e: MouseEvent): void {
		e.preventDefault();
	}

	async function handleCancel(e: MouseEvent): Promise<void> {
		e.preventDefault();
		e.stopPropagation();
		if (actionLocked || phase !== 'recording') return;
		actionLocked = true;
		await emit('overlay:action', { action: 'cancel' });
	}

	async function handleStop(e: MouseEvent): Promise<void> {
		e.preventDefault();
		e.stopPropagation();
		if (actionLocked || phase !== 'recording') return;
		actionLocked = true;
		await emit('overlay:action', { action: 'stop' });
	}

	const isVisible = $derived(phase !== 'idle' && phase !== 'closing');
	const showLivePreview = $derived(
		livePreviewEnabled &&
			liveText.length > 0 &&
			(phase === 'recording' ||
				phase === 'transcribing' ||
				phase === 'transforming'),
	);
	const isPreviewSettling = $derived(
		phase === 'transcribing' || phase === 'transforming',
	);

	$effect(() => {
		liveText;
		if (previewEl) {
			previewEl.scrollTop = previewEl.scrollHeight;
		}
	});
	const displayLabel = $derived.by(() => {
		if (label) return label;
		switch (phase) {
			case 'preparing':
				return '准备中';
			case 'transcribing':
				return '转写中';
			case 'transforming':
				return '润色中';
			case 'done':
				return '已完成';
			case 'empty':
				return '未检测到语音';
			case 'error':
				return '处理失败';
			default:
				return '';
		}
	});

	onMount(async () => {
		document.documentElement.classList.add('overlay-mode');
		document.documentElement.style.background = 'transparent';
		document.body.style.background = 'transparent';

		unlistenState = await listen<OverlayStatePayload>('overlay:state', (event) => {
			if (event.payload) applyState(event.payload);
		});
		unlistenLevel = await listen<OverlayLevelPayload>('overlay:level', (event) => {
			const rms = event.payload?.rms ?? 0;
			if (rms > maxRmsInSession) maxRmsInSession = rms;
			const lvl = rmsToLevel(rms);
			if (lvl > targetLevel) targetLevel = lvl;
		});
		unlistenLiveText = await listen<OverlayLiveTextPayload>(
			'overlay:live-text',
			(event) => {
				const payload = event.payload;
				if (!payload) return;
				if (
					activeSessionId &&
					payload.sessionId &&
					payload.sessionId !== activeSessionId
				) {
					return;
				}
				liveText = payload.text ?? '';
			},
		);

		await emit('overlay:ready');
	});

	onDestroy(() => {
		stopAnimation();
		unlistenState?.();
		unlistenLevel?.();
		unlistenLiveText?.();
	});
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="stage"
	class:interactive={phase === 'recording'}
	onmousedown={preventFocus}
>
	{#if showLivePreview}
		<div
			class="live-preview"
			class:settling={isPreviewSettling}
			aria-live="polite"
		>
			<div class="live-preview-scroll" bind:this={previewEl}>
				{liveText}
			</div>
		</div>
	{/if}
	<div
		class="pill"
		class:visible={isVisible}
		class:recording={phase === 'recording'}
		role="status"
		aria-live="polite"
	>
		{#if phase === 'recording'}
			<button
				type="button"
				class="ctrl cancel"
				tabindex="-1"
				aria-label="取消录音"
				title="取消录音"
				disabled={actionLocked}
				onmousedown={preventFocus}
				onclick={handleCancel}
			>
				<svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
					<path
						d="M2.75 2.75L9.25 9.25M9.25 2.75L2.75 9.25"
						stroke="currentColor"
						stroke-width="1.65"
						stroke-linecap="round"
					/>
				</svg>
			</button>

			<div class="meter-group">
				<div class="bars" class:muted={lowVolume} aria-hidden="true">
					{#each bars as lvl, i (i)}
						<span class="bar" style="height: {Math.round(3 + lvl * 17)}px"></span>
					{/each}
				</div>
				{#if lowVolume}
					<span class="meta warn">声音很小</span>
				{:else}
					<span class="meta timer">{formatElapsed(elapsedSec)}</span>
				{/if}
			</div>

			<button
				type="button"
				class="ctrl stop"
				tabindex="-1"
				aria-label="停止并转写"
				title="停止并转写"
				disabled={actionLocked}
				onmousedown={preventFocus}
				onclick={handleStop}
			>
				<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
					<rect x="1" y="1" width="8" height="8" rx="1.8" fill="currentColor" />
				</svg>
			</button>
		{:else if phase === 'preparing'}
			<span class="dot pulse neutral" aria-hidden="true"></span>
			<span class="text">{displayLabel}</span>
		{:else if phase === 'transcribing'}
			<span class="dots" aria-hidden="true">
				<i></i><i></i><i></i>
			</span>
			<span class="text">{displayLabel}</span>
		{:else if phase === 'transforming'}
			<span class="spinner" aria-hidden="true"></span>
			<span class="text">{displayLabel}</span>
		{:else if phase === 'done'}
			<svg class="icon ok" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
				<circle cx="8" cy="8" r="6.75" stroke="currentColor" stroke-width="1.4" opacity="0.32" />
				<path
					d="M5 8.2L7.1 10.3L11.2 6"
					stroke="currentColor"
					stroke-width="1.7"
					stroke-linecap="round"
					stroke-linejoin="round"
				/>
			</svg>
			<span class="text">{displayLabel}</span>
		{:else if phase === 'empty'}
			<span class="dot amber" aria-hidden="true"></span>
			<span class="text">{displayLabel}</span>
		{:else if phase === 'error'}
			<span class="dot red" aria-hidden="true"></span>
			<span class="text">{displayLabel}</span>
		{/if}
	</div>
</div>

<style>
	:global(html),
	:global(body) {
		background: transparent !important;
		background-color: transparent !important;
		margin: 0 !important;
		padding: 0 !important;
		width: 100%;
		height: 100%;
		overflow: hidden !important;
		user-select: none !important;
		-webkit-user-select: none !important;
		font-family:
			'Segoe UI Variable',
			'Segoe UI',
			'Microsoft YaHei UI',
			system-ui,
			-apple-system,
			sans-serif;
	}

	.stage {
		width: 100vw;
		height: 100vh;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: flex-end;
		gap: 6px;
		padding-bottom: 6px;
		box-sizing: border-box;
		background: transparent;
		pointer-events: none;
	}

	.live-preview {
		max-width: 344px;
		min-width: 120px;
		max-height: 40px;
		padding: 3px 11px;
		border-radius: 11px;
		background: rgba(18, 18, 22, 0.88);
		border: 1px solid rgba(255, 255, 255, 0.12);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
		color: #e4e4e7;
		font-size: 12px;
		line-height: 17px;
		box-sizing: border-box;
		pointer-events: none;
		animation: preview-in 120ms ease;
		transition: opacity 140ms ease;
	}

	.live-preview.settling {
		opacity: 0.78;
	}

	.live-preview-scroll {
		max-height: 34px;
		overflow: hidden;
		word-break: break-word;
		white-space: pre-wrap;
	}

	@keyframes preview-in {
		from {
			opacity: 0;
			transform: translateY(4px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	.pill {
		height: 40px;
		padding: 0 14px;
		border-radius: 9999px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 9px;
		background: rgba(18, 18, 22, 0.92);
		border: 1px solid rgba(255, 255, 255, 0.14);
		box-shadow:
			0 4px 12px rgba(0, 0, 0, 0.34),
			inset 0 1px 0 rgba(255, 255, 255, 0.06);
		color: #f4f4f5;
		opacity: 0;
		transform: translateY(6px) scale(0.96);
		transition:
			opacity 130ms ease,
			transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
		white-space: nowrap;
		box-sizing: border-box;
		pointer-events: none;
	}

	.pill.visible {
		opacity: 1;
		transform: translateY(0) scale(1);
	}

	.pill.recording {
		padding: 0 7px;
		gap: 10px;
		pointer-events: auto;
	}

	.ctrl {
		width: 26px;
		height: 26px;
		border-radius: 9999px;
		border: none;
		padding: 0;
		margin: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		outline: none;
		flex-shrink: 0;
		transition:
			background-color 120ms ease,
			color 120ms ease,
			transform 90ms ease;
	}

	.ctrl:active:not(:disabled) {
		transform: scale(0.92);
	}

	.ctrl:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.ctrl.cancel {
		background: rgba(255, 255, 255, 0.08);
		color: #a1a1aa;
	}

	.ctrl.cancel:hover:not(:disabled) {
		background: rgba(239, 68, 68, 0.22);
		color: #fca5a5;
	}

	.ctrl.stop {
		background: #ef4444;
		color: #ffffff;
	}

	.ctrl.stop:hover:not(:disabled) {
		background: #dc2626;
	}

	.meter-group {
		display: inline-flex;
		align-items: center;
		gap: 9px;
		padding: 0 2px;
	}

	.bars {
		height: 22px;
		display: inline-flex;
		align-items: center;
		gap: 2.5px;
	}

	.bar {
		width: 2.5px;
		min-height: 3px;
		border-radius: 9999px;
		background: #f4f4f5;
		transition: height 48ms linear;
	}

	.bars.muted .bar {
		background: rgba(251, 191, 36, 0.72);
	}

	.meta {
		font-size: 12px;
		font-weight: 500;
		line-height: 1;
	}

	.meta.timer {
		color: #d4d4d8;
		font-variant-numeric: tabular-nums;
		min-width: 28px;
		text-align: right;
	}

	.meta.warn {
		color: #fbbf24;
		font-size: 11.5px;
	}

	.text {
		font-size: 12.5px;
		font-weight: 500;
		letter-spacing: 0.01em;
		color: #f4f4f5;
		line-height: 1;
	}

	.dot {
		width: 7px;
		height: 7px;
		border-radius: 9999px;
		flex-shrink: 0;
	}

	.dot.neutral {
		background: #e4e4e7;
	}

	.dot.amber {
		background: #f59e0b;
	}

	.dot.red {
		background: #ef4444;
	}

	.dot.pulse {
		animation: pulse 1.1s ease-in-out infinite;
	}

	.icon.ok {
		color: #22c55e;
		flex-shrink: 0;
	}

	.dots {
		display: inline-flex;
		align-items: center;
		gap: 3px;
	}

	.dots i {
		display: block;
		width: 4.5px;
		height: 4.5px;
		border-radius: 9999px;
		background: #e4e4e7;
		animation: bounce 1.05s ease-in-out infinite;
	}

	.dots i:nth-child(2) {
		animation-delay: 0.16s;
	}

	.dots i:nth-child(3) {
		animation-delay: 0.32s;
	}

	.spinner {
		width: 12px;
		height: 12px;
		border-radius: 9999px;
		border: 1.8px solid rgba(255, 255, 255, 0.22);
		border-top-color: #f4f4f5;
		animation: spin 0.72s linear infinite;
		flex-shrink: 0;
	}

	@keyframes pulse {
		0%,
		100% {
			opacity: 0.35;
			transform: scale(0.85);
		}
		50% {
			opacity: 1;
			transform: scale(1.08);
		}
	}

	@keyframes bounce {
		0%,
		80%,
		100% {
			opacity: 0.32;
			transform: translateY(0);
		}
		40% {
			opacity: 1;
			transform: translateY(-2.5px);
		}
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
</style>
