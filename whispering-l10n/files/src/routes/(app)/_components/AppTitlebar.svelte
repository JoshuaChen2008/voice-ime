<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { commandCallbacks } from '$lib/commands';
	import { commandPalette } from '$lib/components/CommandPalette.svelte';
	import { notificationLog } from '$lib/components/NotificationLog.svelte';
	import { updateDialog } from '$lib/components/UpdateDialog.svelte';
	import { desktopRpc, rpc } from '$lib/query';
	import { isLocalSpeachesUrl } from '$lib/query/desktop/asr.svelte';
	import {
		formatSpeachesModelLabel,
		getLocalSpeachesModelOptions,
		normalizeSpeachesModelAlias,
	} from '$lib/services/isomorphic/transcription/self-hosted/speaches';
	import { settings } from '$lib/stores/settings.svelte';
	import { transcriptionProfiles } from '$lib/stores/transcription-profiles.svelte';
	import { updaterState } from '$lib/stores/updater.svelte';
	import { vadRecorder } from '$lib/stores/vad-recorder.svelte';
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Kbd from '@epicenter/ui/kbd';
	import * as Popover from '@epicenter/ui/popover';
	import { Separator } from '@epicenter/ui/separator';
	import * as Sidebar from '@epicenter/ui/sidebar';
	import { cn } from '@epicenter/ui/utils';
	import { createQuery } from '@tanstack/svelte-query';
	import ArrowUpCircleIcon from '@lucide/svelte/icons/arrow-up-circle';
	import BellIcon from '@lucide/svelte/icons/bell';
	import BookMarkedIcon from '@lucide/svelte/icons/book-marked';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import HomeIcon from '@lucide/svelte/icons/house';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ListIcon from '@lucide/svelte/icons/list';
	import Minimize2Icon from '@lucide/svelte/icons/minimize-2';
	import MinusIcon from '@lucide/svelte/icons/minus';
	import PinIcon from '@lucide/svelte/icons/pin';
	import PinOffIcon from '@lucide/svelte/icons/pin-off';
	import PlayIcon from '@lucide/svelte/icons/play';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import SquareIcon from '@lucide/svelte/icons/square';
	import XIcon from '@lucide/svelte/icons/x';
	import { onMount } from 'svelte';

	const isDesktop = Boolean(window.__TAURI_INTERNALS__);
	const { mainWindow } = desktopRpc;

	let maximized = $state(false);
	let asrPopoverOpen = $state(false);

	onMount(() => {
		if (!isDesktop) return;
		const subscription = mainWindow.watchMaximized(
			(value) => (maximized = value),
		);
		return () => void subscription.then(({ data }) => data?.());
	});

	const getRecorderStateQuery = createQuery(
		() => rpc.recorder.getRecorderState.options,
	);

	const isManualRecording = $derived(getRecorderStateQuery.data === 'RECORDING');
	const isVadRecording = $derived(vadRecorder.state !== 'IDLE');
	const isRecording = $derived(isManualRecording || isVadRecording);

	function stopActiveRecording() {
		if (isManualRecording) {
			void commandCallbacks.toggleManualRecording();
		} else if (isVadRecording) {
			void commandCallbacks.toggleVadRecording();
		}
	}

	const navItems = [
		{
			label: 'Home',
			href: '/',
			icon: HomeIcon,
			isActive: (pathname: string) => pathname === '/',
		},
		{
			label: 'Recordings',
			href: '/recordings',
			icon: ListIcon,
			isActive: (pathname: string) =>
				pathname === '/recordings' || pathname.startsWith('/recordings/'),
		},
		{
			label: 'Polish Modes',
			href: '/transformations',
			icon: LayersIcon,
			isActive: (pathname: string) =>
				pathname === '/transformations' ||
				pathname.startsWith('/transformations/'),
		},
		{
			label: 'Dictionary',
			href: '/dictionary',
			icon: BookMarkedIcon,
			isActive: (pathname: string) => pathname === '/dictionary',
		},
		{
			label: 'Settings',
			href: '/settings',
			icon: SettingsIcon,
			isActive: (pathname: string) =>
				pathname === '/settings' || pathname.startsWith('/settings/'),
		},
	] as const;

	const currentPageLabel = $derived.by(() => {
		const path = page.url.pathname;
		if (path === '/') return 'Console';
		if (path === '/recordings' || path.startsWith('/recordings/'))
			return 'Recordings';
		if (path === '/transformations' || path.startsWith('/transformations/'))
			return 'Polish Modes';
		if (path === '/dictionary') return 'Dictionary';
		if (path === '/settings' || path.startsWith('/settings/'))
			return 'Settings';
		return 'Console';
	});

	const showAsrPill = $derived(
		isDesktop &&
			settings.value['transcription.selectedTranscriptionService'] ===
				'speaches' &&
			isLocalSpeachesUrl(settings.value['transcription.speaches.baseUrl']),
	);
	const asrStatus = $derived(showAsrPill ? desktopRpc.asr.status : undefined);
	const asrPending = $derived(showAsrPill ? desktopRpc.asr.pending : null);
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

	const asrBadge = $derived.by(() => {
		if (
			asrPending === 'start' ||
			asrPending === 'restart' ||
			asrStatus?.state === 'starting'
		) {
			return {
				dot: 'bg-amber-500',
				label: 'ASR Starting',
				translate: true,
			};
		}
		if (!asrStatus) {
			return {
				dot: 'bg-zinc-400',
				label: 'ASR Checking',
				translate: true,
			};
		}
		if (asrStatus.state === 'error') {
			return {
				dot: 'bg-destructive',
				label: 'ASR Error',
				translate: true,
			};
		}
		if (asrStatus.state === 'stopped') {
			return {
				dot: 'bg-destructive/80',
				label: 'ASR Offline',
				translate: true,
			};
		}
		if (!asrStatus.loadedModel) {
			return {
				dot: 'bg-sky-500',
				label: 'ASR Standby',
				translate: true,
			};
		}
		const shortModel = formatSpeachesModelLabel(asrStatus.loadedModel);
		const device = asrStatus.device ? ` · ${asrStatus.device.toUpperCase()}` : '';
		return {
			dot: 'bg-emerald-500',
			label: `${shortModel}${device}`,
			translate: false,
		};
	});

	const isPinned = $derived(settings.value['system.alwaysOnTop'] === 'Always');
	function togglePin() {
		settings.updateKey('system.alwaysOnTop', isPinned ? 'Never' : 'Always');
	}

	function formatIdleSeconds(seconds: number) {
		const mins = Math.floor(seconds / 60);
		const secs = Math.floor(seconds % 60);
		if (mins <= 0) return `${secs}s`;
		return `${mins}m ${String(secs).padStart(2, '0')}s`;
	}
</script>

<header
	class="sticky top-0 z-30 flex h-[38px] w-full shrink-0 select-none items-stretch border-b border-border/80 bg-sidebar/95 backdrop-blur-sm"
>
	<!-- Left: sidebar trigger or inline nav + brand breadcrumb -->
	<div class="flex min-w-0 items-center gap-1.5 pl-2 pr-1">
		{#if settings.value['ui.layoutMode'] === 'sidebar'}
			<Sidebar.Trigger class="size-7 shrink-0" />
		{/if}

		<a
			href="/"
			class="flex shrink-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent/70"
		>
			<svg
				viewBox="0 0 512 512"
				class="size-[22px] shrink-0"
				fill="none"
				aria-hidden="true"
			>
				<path
					d="M 156 32 L 356 32 C 434 32 480 78 480 156 L 480 356 C 480 434 434 480 356 480 L 156 480 C 78 480 32 434 32 356 L 32 156 C 32 78 78 32 156 32 Z"
					fill="#DDD6CC"
				/>
				<path
					d="M 156 33.25 L 356 33.25 C 433.2 33.25 478.75 78.8 478.75 156 L 478.75 356 C 478.75 433.2 433.2 478.75 356 478.75 L 156 478.75 C 78.8 478.75 33.25 433.2 33.25 356 L 33.25 156 C 33.25 78.8 78.8 33.25 156 33.25 Z"
					stroke="#C5BDB1"
					stroke-width="2.5"
				/>
				<rect x="76" y="84" width="360" height="352" rx="72" fill="#C4BCB0" />
				<rect x="76" y="74" width="360" height="344" rx="70" fill="#FAF7F2" />
				<g fill="#232220">
					<circle cx="210" cy="268" r="22" />
					<circle cx="274" cy="268" r="22" />
					<circle cx="242" cy="323.4" r="22" />
					<circle cx="178" cy="323.4" r="22" />
					<circle cx="146" cy="268" r="22" />
					<circle cx="178" cy="212.6" r="22" />
					<circle cx="242" cy="212.6" r="22" />
				</g>
				<circle cx="348" cy="154" r="35" fill="#EE4B22" />
				<rect x="220" y="384" width="72" height="10" rx="5" fill="#D5CEC2" />
			</svg>
			<span class="hidden font-semibold tracking-tight sm:inline" data-no-translate>
				voice-ime
			</span>
		</a>

		{#if settings.value['ui.layoutMode'] === 'sidebar'}
			<span
				data-tauri-drag-region
				class="hidden text-xs text-muted-foreground/60 sm:inline"
			>
				/
			</span>
			<span
				data-tauri-drag-region
				class="min-w-0 truncate text-xs font-medium text-muted-foreground"
			>
				{currentPageLabel}
			</span>
		{:else}
			<Separator orientation="vertical" class="mx-1 h-4" />
			<nav class="flex items-center gap-0.5" aria-label="Navigation">
				{#each navItems as item (item.href)}
					{@const Icon = item.icon}
					{@const active = item.isActive(page.url.pathname)}
					<a
						href={item.href}
						class={cn(
							'flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors',
							active
								? 'bg-accent text-accent-foreground'
								: 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
						)}
						aria-current={active ? 'page' : undefined}
					>
						<Icon class="size-3.5 shrink-0" />
						<span class="hidden md:inline">{item.label}</span>
					</a>
				{/each}
			</nav>
		{/if}
	</div>

	<!-- Center: drag region + live recording indicator -->
	<div
		data-tauri-drag-region
		class="flex min-w-6 flex-1 items-center justify-center px-2"
	>
		{#if isRecording}
			<button
				type="button"
				onclick={stopActiveRecording}
				class="inline-flex h-6 items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/15 px-2.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/25"
			>
				<span class="relative flex size-2">
					<span
						class="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive opacity-75"
					></span>
					<span
						class="relative inline-flex size-2 rounded-full bg-destructive"
					></span>
				</span>
				<span>Recording · Click to stop</span>
			</button>
		{/if}
	</div>

	<!-- Right: utilities + Windows 11 chrome -->
	<div class="flex items-center gap-1 pr-1">
		<!-- Command Palette trigger -->
		<button
			type="button"
			onclick={() => commandPalette.open()}
			title="Command Palette (Ctrl+K)"
			aria-label="Command Palette"
			class="hidden h-[26px] items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:inline-flex"
		>
			<SearchIcon class="size-3.5" />
			<Kbd.Root class="h-4 px-1 text-[10px] font-medium" data-no-translate>
				Ctrl K
			</Kbd.Root>
		</button>

		<!-- Available Update Pill (monochrome, visible even under errors-only toasts) -->
		{#if isDesktop && updaterState.availableUpdate}
			<button
				type="button"
				onclick={() => {
					if (updaterState.availableUpdate) {
						updateDialog.open(updaterState.availableUpdate);
					}
				}}
				title="Update Available"
				aria-label="Update Available"
				class="inline-flex h-[26px] items-center gap-1.5 rounded-md border border-foreground/25 bg-accent/80 px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
			>
				<ArrowUpCircleIcon class="size-3.5 shrink-0" />
				<span data-no-translate>v{updaterState.availableUpdate.version}</span>
			</button>
		{/if}

		<!-- Local ASR Status Popover -->
		{#if showAsrPill}
			<Popover.Root bind:open={asrPopoverOpen}>
				<Popover.Trigger>
					{#snippet child({ props })}
						<button
							{...props}
							type="button"
							class="inline-flex h-[26px] max-w-[120px] items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent sm:max-w-[168px]"
							aria-label="Local ASR status"
						>
							<span
								class={cn('size-2 shrink-0 rounded-full', asrBadge.dot)}
							></span>
							<span
								class="truncate"
								data-no-translate={asrBadge.translate ? undefined : ''}
							>
								{asrBadge.label}
							</span>
						</button>
					{/snippet}
				</Popover.Trigger>
				<Popover.Content align="end" class="w-80 p-3.5">
					<div class="space-y-3">
						<div class="flex items-center justify-between gap-2">
							<div class="flex items-center gap-2">
								<span
									class={cn('size-2 shrink-0 rounded-full', asrBadge.dot)}
								></span>
								<span class="text-sm font-semibold">Local ASR</span>
							</div>
							{#if asrStatus}
								<Badge variant={asrStatus.managed ? 'secondary' : 'outline'}>
									{asrStatus.managed ? 'Managed' : 'External'}
								</Badge>
							{/if}
						</div>

						<div
							class="space-y-1.5 rounded-md border bg-muted/30 p-2.5 text-xs"
						>
							<div class="flex items-center justify-between gap-2">
								<span class="text-muted-foreground">Endpoint</span>
								<span
									class="truncate font-mono text-[11px]"
									data-no-translate
								>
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
									{asrStatus?.loadedModel ?? 'Standby (unloaded)'}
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
							{#if asrStatus?.idleSeconds != null && asrStatus?.idleUnloadSeconds != null}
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
												transcriptionProfiles.activateLocalSpeachesModel(
													model.id,
												)}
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

						<Button
							size="sm"
							variant="ghost"
							class="h-7 w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground"
							onclick={() => {
								asrPopoverOpen = false;
								goto('/settings/transcription');
							}}
						>
							<SlidersHorizontalIcon class="size-3.5" />
							<span>Transcription Settings</span>
						</Button>
					</div>
				</Popover.Content>
			</Popover.Root>
		{/if}

		<!-- Notification History button -->
		<button
			type="button"
			title="Notification History"
			aria-label="Notification History"
			onclick={() => (notificationLog.isOpen = true)}
			class="relative inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
		>
			<BellIcon class="size-3.5" />
			{#if notificationLog.unreadErrorCount > 0}
				<span
					class="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-1 text-[9px] font-semibold tabular-nums text-white"
				>
					{notificationLog.unreadErrorCount > 9
						? '9+'
						: notificationLog.unreadErrorCount}
				</span>
			{/if}
		</button>

		{#if isDesktop}
			<!-- Always on Top Pin -->
			<button
				type="button"
				title={isPinned ? 'Unpin window' : 'Pin window on top'}
				aria-label={isPinned ? 'Unpin window' : 'Pin window on top'}
				aria-pressed={isPinned}
				onclick={togglePin}
				class={cn(
					'inline-flex size-7 items-center justify-center rounded-md transition-colors',
					isPinned
						? 'bg-primary/15 text-primary hover:bg-primary/20'
						: 'text-muted-foreground hover:bg-accent hover:text-foreground',
				)}
			>
				{#if isPinned}
					<PinIcon class="size-3.5" />
				{:else}
					<PinOffIcon class="size-3.5" />
				{/if}
			</button>

			<!-- Hide to Tray -->
			<button
				type="button"
				title="Hide to Tray"
				aria-label="Hide to Tray"
				onclick={mainWindow.hide}
				class="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<Minimize2Icon class="size-3.5" />
			</button>
		{/if}
	</div>

	{#if isDesktop}
		<div class="my-2 w-px shrink-0 bg-border/80"></div>
		<!-- Windows 11 native-feel caption controls -->
		<div class="flex shrink-0 items-stretch">
			<button
				type="button"
				title="Minimize"
				aria-label="Minimize"
				onclick={mainWindow.minimize}
				class="win-caption-btn"
			>
				<MinusIcon class="size-3.5" />
			</button>
			<button
				type="button"
				title={maximized ? 'Restore' : 'Maximize'}
				aria-label={maximized ? 'Restore' : 'Maximize'}
				onclick={mainWindow.toggleMaximize}
				class="win-caption-btn"
			>
				{#if maximized}
					<CopyIcon class="size-3" />
				{:else}
					<SquareIcon class="size-3" />
				{/if}
			</button>
			<button
				type="button"
				title="Close"
				aria-label="Close"
				onclick={mainWindow.close}
				class="win-caption-btn win-caption-close"
			>
				<XIcon class="size-3.5" />
			</button>
		</div>
	{/if}
</header>

<style>
	.win-caption-btn {
		display: grid;
		place-items: center;
		width: 46px;
		height: 100%;
		color: var(--muted-foreground);
		transition:
			background-color 120ms ease,
			color 120ms ease;
	}
	.win-caption-btn:hover {
		background: var(--accent);
		color: var(--foreground);
	}
	.win-caption-close:hover {
		background: #c42b1c;
		color: #ffffff;
	}
</style>
