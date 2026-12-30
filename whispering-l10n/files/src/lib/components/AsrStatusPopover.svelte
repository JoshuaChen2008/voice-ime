<script lang="ts">
	import type { Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import { desktopRpc } from '$lib/query';
	import { isLocalSpeachesUrl } from '$lib/query/desktop/asr.svelte';
	import {
		getLocalSpeachesModelOptions,
		normalizeSpeachesModelAlias,
	} from '$lib/services/isomorphic/transcription/self-hosted/speaches';
	import {
		type ModelLedStatus,
		resolveModelLedHealth,
	} from '$lib/services/isomorphic/transcription-profiles';
	import {
		getSelectedTranscriptionService,
		isTranscriptionServiceConfigured,
	} from '$lib/settings/transcription-validation';
	import { settings } from '$lib/stores/settings.svelte';
	import { transcriptionProfiles } from '$lib/stores/transcription-profiles.svelte';
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Popover from '@epicenter/ui/popover';
	import { cn } from '@epicenter/ui/utils';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import PlayIcon from '@lucide/svelte/icons/play';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';

	let {
		trigger,
		align = 'start',
		side = 'bottom',
	}: {
		trigger: Snippet<
			[
				{
					props: Record<string, unknown>;
					status: ModelLedStatus;
					statusLabel: string;
				},
			]
		>;
		align?: 'start' | 'center' | 'end';
		side?: 'top' | 'bottom' | 'left' | 'right';
	} = $props();

	const isDesktop = Boolean(window.__TAURI_INTERNALS__);

	let open = $state(false);

	const selectedService = $derived(getSelectedTranscriptionService());
	const isLocalSpeaches = $derived(
		isDesktop &&
			settings.value['transcription.selectedTranscriptionService'] ===
				'speaches' &&
			isLocalSpeachesUrl(settings.value['transcription.speaches.baseUrl']),
	);

	const asrStatus = $derived(isLocalSpeaches ? desktopRpc.asr.status : undefined);
	const asrPending = $derived(isLocalSpeaches ? desktopRpc.asr.pending : null);
	const asrExternal = $derived(
		asrStatus?.state === 'running' && !asrStatus.managed,
	);
	const asrBusy = $derived(
		asrPending !== null || asrStatus?.state === 'starting',
	);
	const localModelOptions = $derived(
		getLocalSpeachesModelOptions(asrStatus?.availableModels),
	);
	const selectedModelAlias = $derived(
		normalizeSpeachesModelAlias(settings.value['transcription.speaches.modelId']),
	);
	const isConfigured = $derived(
		selectedService ? isTranscriptionServiceConfigured(selectedService) : false,
	);

	const ledStatus = $derived<ModelLedStatus>(
		resolveModelLedHealth({
			isDesktop,
			isLocalSpeaches,
			isConfigured,
			selectedModelId: settings.value['transcription.speaches.modelId'],
			asrStatus,
		}),
	);

	const statusLabel = $derived(
		ledStatus === 'ready' ? 'Model ready' : 'Model missing',
	);

	const activeProfile = $derived(transcriptionProfiles.activeProfile);

	function formatIdleSeconds(seconds: number) {
		const mins = Math.floor(seconds / 60);
		const secs = Math.floor(seconds % 60);
		if (mins <= 0) return `${secs}s`;
		return `${mins}m ${String(secs).padStart(2, '0')}s`;
	}
</script>

<Popover.Root bind:open>
	<Popover.Trigger>
		{#snippet child({ props })}
			{@render trigger({ props, status: ledStatus, statusLabel })}
		{/snippet}
	</Popover.Trigger>
	<Popover.Content {align} {side} class="w-80 p-3.5">
		<div class="space-y-3">
			<div class="flex items-center justify-between gap-2">
				<div class="flex items-center gap-2">
					<span
						class={cn(
							'size-2 shrink-0 rounded-full',
							ledStatus === 'ready' ? 'bg-emerald-500' : 'bg-destructive',
						)}
					></span>
					<span class="text-sm font-semibold">
						{isLocalSpeaches ? 'Local ASR' : 'Voice Transcription'}
					</span>
				</div>
				{#if isLocalSpeaches && asrStatus}
					<Badge variant={asrStatus.managed ? 'secondary' : 'outline'}>
						{asrStatus.managed ? 'Managed' : 'External'}
					</Badge>
				{:else}
					<Badge variant={ledStatus === 'ready' ? 'secondary' : 'destructive'}>
						{statusLabel}
					</Badge>
				{/if}
			</div>

			{#if isLocalSpeaches}
				<div class="space-y-1.5 rounded-lg border bg-muted/30 p-2.5 text-xs">
					<div class="flex items-center justify-between gap-2">
						<span class="text-muted-foreground">Endpoint</span>
						<span class="truncate font-mono text-[11px]" data-no-translate>
							{asrStatus?.baseUrl ||
								settings.value['transcription.speaches.baseUrl']}
						</span>
					</div>
					<div class="flex items-center justify-between gap-2">
						<span class="text-muted-foreground">Model</span>
						<span
							class="truncate font-medium"
							data-no-translate={asrStatus?.loadedModel ? '' : undefined}
						>
							{asrStatus?.loadedModel ??
								(ledStatus === 'ready'
									? 'Standby (unloaded)'
									: 'Model missing')}
						</span>
					</div>
					{#if asrStatus?.device}
						<div class="flex items-center justify-between gap-2">
							<span class="text-muted-foreground">Device</span>
							<span class="font-mono uppercase" data-no-translate>
								{asrStatus.device}
							</span>
						</div>
					{/if}
					{#if asrStatus?.idleSeconds != null && asrStatus?.idleUnloadSeconds != null && asrStatus.idleUnloadSeconds > 0}
						<div class="flex items-center justify-between gap-2">
							<span class="text-muted-foreground">Idle Unload</span>
							<span class="font-mono tabular-nums" data-no-translate>
								{formatIdleSeconds(asrStatus.idleSeconds)} / {formatIdleSeconds(
									asrStatus.idleUnloadSeconds,
								)}
							</span>
						</div>
					{/if}
				</div>

				{#if localModelOptions.length > 1}
					<div class="space-y-1.5">
						<span class="text-xs font-medium text-muted-foreground">
							Switch Model
						</span>
						<div class="flex flex-wrap gap-1.5">
							{#each localModelOptions as model (model.id)}
								{@const isSelected = selectedModelAlias === model.id}
								<Button
									type="button"
									size="sm"
									variant={isSelected ? 'secondary' : 'outline'}
									class={cn(
										'h-7 flex-1 px-2 text-xs',
										isSelected
											? 'border border-foreground/30 font-medium text-foreground'
											: 'text-muted-foreground',
									)}
									aria-pressed={isSelected}
									onclick={() =>
										transcriptionProfiles.activateLocalSpeachesModel(model.id)}
								>
									<span class="truncate" data-no-translate>
										{model.label}
									</span>
								</Button>
							{/each}
						</div>
					</div>
				{/if}

				{#if asrStatus?.lastError}
					<div
						class="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive break-words"
					>
						{asrStatus.lastError}
					</div>
				{/if}

				<div class="flex flex-wrap items-center gap-1.5">
					<Button
						size="sm"
						variant="secondary"
						class="h-7 flex-1 gap-1.5 text-xs"
						disabled={asrBusy || asrExternal}
						onclick={() => void desktopRpc.asr.restart()}
					>
						{#if asrStatus?.managed}
							<RotateCwIcon class="size-3.5" />
							<span>Restart ASR</span>
						{:else}
							<PlayIcon class="size-3.5" />
							<span>Start ASR</span>
						{/if}
					</Button>
					<Button
						size="sm"
						variant="outline"
						class="h-7 gap-1.5 text-xs"
						disabled={asrBusy || !asrStatus?.loadedModel}
						onclick={() => void desktopRpc.asr.unload()}
					>
						<CpuIcon class="size-3.5" />
						<span>Unload VRAM</span>
					</Button>
				</div>
			{:else}
				<div class="space-y-1.5 rounded-lg border bg-muted/30 p-2.5 text-xs">
					<div class="flex items-center justify-between gap-2">
						<span class="text-muted-foreground">Configuration Name</span>
						<span
							class="truncate font-medium"
							data-no-translate={activeProfile?.name ? '' : undefined}
						>
							{activeProfile?.name || selectedService?.name || 'Not configured'}
						</span>
					</div>
					<div class="flex items-center justify-between gap-2">
						<span class="text-muted-foreground">Status</span>
						<span
							class={ledStatus === 'ready'
								? 'font-medium text-emerald-700 dark:text-emerald-400'
								: 'font-medium text-destructive'}
						>
							{statusLabel}
						</span>
					</div>
				</div>
			{/if}

			<Button
				size="sm"
				variant="ghost"
				class="h-7 w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground"
				onclick={() => {
					open = false;
					goto('/settings/transcription');
				}}
			>
				<SlidersHorizontalIcon class="size-3.5" />
				<span>Transcription Settings</span>
			</Button>
		</div>
	</Popover.Content>
</Popover.Root>
