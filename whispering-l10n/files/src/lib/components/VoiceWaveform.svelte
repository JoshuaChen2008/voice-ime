<script lang="ts">
	import { listen, type UnlistenFn } from '@tauri-apps/api/event';
	import { onDestroy, onMount } from 'svelte';

	interface Props {
		recording: boolean;
		listening?: boolean;
		onclick?: () => void;
	}

	let { recording, listening = false, onclick }: Props = $props();

	const BAR_COUNT = 52;
	// Natural quiescent speech-wave silhouette for instant audio recognition at idle.
	const IDLE_PROFILE = [
		0.08, 0.11, 0.15, 0.1, 0.07, 0.13, 0.22, 0.32, 0.25, 0.14, 0.09, 0.16,
		0.28, 0.42, 0.52, 0.38, 0.24, 0.15, 0.1, 0.18, 0.34, 0.48, 0.62, 0.72,
		0.56, 0.44, 0.68, 0.54, 0.38, 0.26, 0.18, 0.12, 0.2, 0.36, 0.5, 0.42,
		0.28, 0.16, 0.1, 0.14, 0.24, 0.32, 0.22, 0.14, 0.09, 0.12, 0.16, 0.11,
		0.08, 0.07, 0.06, 0.05,
	];

	let bars = $state<number[]>(IDLE_PROFILE.map((v) => v * 0.45));
	let elapsedSec = $state(0);
	let liveDb = $state<number | null>(null);
	let lowVolume = $state(false);

	let targetLevel = 0;
	let smoothedLevel = 0;
	let maxRms = 0;
	let startedAt = 0;
	let lastShift = 0;
	let rafId: number | null = null;
	let unlistenLevel: UnlistenFn | null = null;

	function rmsToNorm(rms: number): number {
		if (rms <= 1e-5) return 0;
		const db = 20 * Math.log10(rms);
		liveDb = Math.max(-60, Math.min(0, Math.round(db)));
		const norm = Math.max(0, Math.min(1, (db + 54) / 42));
		return Math.pow(norm, 0.82);
	}

	function formatElapsed(sec: number): string {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return `${m}:${s < 10 ? '0' : ''}${s}`;
	}

	function stopLoop() {
		if (rafId !== null) {
			cancelAnimationFrame(rafId);
			rafId = null;
		}
	}

	function startLoop() {
		stopLoop();
		const tick = (now: number) => {
			if (!recording && !listening) {
				rafId = null;
				return;
			}

			const alpha = targetLevel > smoothedLevel ? 0.58 : 0.18;
			smoothedLevel += (targetLevel - smoothedLevel) * alpha;
			if (smoothedLevel < 0.004) smoothedLevel = 0;
			targetLevel *= 0.86;

			// Scroll right-to-left every ~55ms like Pixel Recorder / Voice Memos.
			if (now - lastShift >= 55) {
				lastShift = now;
				const breath =
					smoothedLevel < 0.03
						? 0.05 + 0.03 * Math.abs(Math.sin(now * 0.004))
						: 0;
				// Add slight organic micro-texture so spoken syllables feel alive.
				const sample = Math.min(
					1,
					Math.max(
						breath,
						smoothedLevel * (0.86 + 0.28 * Math.abs(Math.sin(now * 0.017))),
					),
				);
				bars = [...bars.slice(1), sample];
			}

			if (recording && startedAt > 0) {
				const diff = Math.max(0, Date.now() - startedAt);
				const sec = Math.floor(diff / 1000);
				if (sec !== elapsedSec) elapsedSec = sec;
				lowVolume = diff >= 2200 && maxRms < 0.0045;
			}

			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
	}

	$effect(() => {
		if (recording || listening) {
			startedAt = Date.now();
			elapsedSec = 0;
			maxRms = 0;
			lowVolume = false;
			targetLevel = 0;
			smoothedLevel = 0;
			lastShift = 0;
			bars = Array(BAR_COUNT).fill(0.05);
			startLoop();
		} else {
			stopLoop();
			elapsedSec = 0;
			liveDb = null;
			lowVolume = false;
			bars = IDLE_PROFILE.map((v) => v * 0.48);
		}
		return () => stopLoop();
	});

	onMount(async () => {
		if (!window.__TAURI_INTERNALS__) return;
		try {
			unlistenLevel = await listen<{ rms: number }>('overlay:level', (event) => {
				const rms = event.payload?.rms ?? 0;
				if (rms > maxRms) maxRms = rms;
				const lvl = rmsToNorm(rms);
				if (lvl > targetLevel) targetLevel = lvl;
			});
		} catch {
			// Non-fatal in preview/non-Tauri contexts
		}
	});

	onDestroy(() => {
		stopLoop();
		unlistenLevel?.();
	});
</script>

<!-- Interactive studio voice waveform stage -->
<button
	type="button"
	{onclick}
	aria-label={recording ? 'Stop recording' : 'Start recording'}
	class="group relative flex h-32 w-full cursor-pointer flex-col justify-center overflow-hidden rounded-2xl bg-[var(--voice-surface-low)] px-5 transition-colors hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
>
	<!-- Subtle horizontal zero-crossing audio axis -->
	<div
		aria-hidden="true"
		class="pointer-events-none absolute inset-x-5 top-1/2 h-px -translate-y-1/2 bg-border"
	></div>

	<!-- Whisper-faint studio dB reference labels on left -->
	<div
		aria-hidden="true"
		class="pointer-events-none absolute left-3 top-2.5 flex flex-col justify-between text-[9px] font-mono tabular-nums text-muted-foreground/45"
		style="height: calc(100% - 20px);"
	>
		<span>0 dB</span>
		<span>-24</span>
		<span>-48</span>
	</div>

	<!-- Live recording timer / standby badge on top-right -->
	<div
		class="pointer-events-none absolute right-3.5 top-2.5 flex items-center gap-1.5 text-[11px] font-mono tabular-nums"
	>
		{#if recording}
			<span class="relative flex size-2">
				<span
					class="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--voice-accent)] opacity-75"
				></span>
				<span
					class="relative inline-flex size-2 rounded-full bg-[var(--voice-accent)]"
				></span>
			</span>
			<span class="font-semibold text-[var(--voice-accent-ink)]">
				{formatElapsed(elapsedSec)}
			</span>
			{#if lowVolume}
				<span class="text-amber-600 dark:text-amber-400">· Low input</span>
			{:else if liveDb !== null}
				<span class="text-muted-foreground">{liveDb} dB</span>
			{/if}
		{:else if listening}
			<span class="size-2 rounded-full bg-amber-500"></span>
			<span class="font-medium text-amber-600 dark:text-amber-400">VAD Listening</span>
		{:else}
			<span class="text-muted-foreground/70">16 kHz · Float32</span>
		{/if}
	</div>

	<!-- 52-bar scrolling vertical audio waveform -->
	<div
		aria-hidden="true"
		class="relative mx-auto flex h-20 w-full max-w-[660px] items-center justify-center gap-[3.5px] pl-6"
	>
		{#each bars as lvl, i (i)}
			{@const px = Math.max(4, Math.round(4 + lvl * 68))}
			{@const isLiveLead = recording && i >= BAR_COUNT - 10}
			{@const isPeak = recording && lvl > 0.58}
			{@const isCenterAccent = !recording && !listening && (i === 23 || i === 24 || i === 26)}
			<span
				class="w-[3px] shrink-0 rounded-full transition-[height,background-color] duration-75"
				style="height: {px}px; background-color: {isLiveLead || isPeak
					? 'var(--voice-accent)'
					: recording
						? 'var(--foreground)'
						: listening
							? 'var(--warning)'
							: isCenterAccent
								? 'var(--voice-accent)'
								: 'color-mix(in srgb, var(--foreground) 22%, transparent)'}; opacity: {recording
					? isLiveLead || isPeak
						? 1
						: 0.72
					: isCenterAccent
						? 0.82
						: 0.9};"
			></span>
		{/each}

		<!-- Live vertical recording playhead needle at right leading edge -->
		{#if recording}
			<span
				class="ml-1 h-16 w-[2px] shrink-0 rounded-full bg-[var(--voice-accent)] shadow-[0_0_8px_var(--voice-accent)]"
			></span>
		{/if}
	</div>
</button>
