<script lang="ts">
	import { page } from '$app/state';
	import { commandCallbacks } from '$lib/commands';
	import AsrStatusPopover from '$lib/components/AsrStatusPopover.svelte';
	import { commandPalette } from '$lib/components/CommandPalette.svelte';
	import { notificationLog } from '$lib/components/NotificationLog.svelte';
	import { updateDialog } from '$lib/components/UpdateDialog.svelte';
	import VoiceImeLogo from '$lib/components/VoiceImeLogo.svelte';
	import { desktopRpc, rpc } from '$lib/query';
	import { settings } from '$lib/stores/settings.svelte';
	import { updaterState } from '$lib/stores/updater.svelte';
	import { vadRecorder } from '$lib/stores/vad-recorder.svelte';
	import * as Kbd from '@epicenter/ui/kbd';
	import { Separator } from '@epicenter/ui/separator';
	import * as Sidebar from '@epicenter/ui/sidebar';
	import { cn } from '@epicenter/ui/utils';
	import { createQuery } from '@tanstack/svelte-query';
	import ArrowUpCircleIcon from '@lucide/svelte/icons/arrow-up-circle';
	import BellIcon from '@lucide/svelte/icons/bell';
	import BookMarkedIcon from '@lucide/svelte/icons/book-marked';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import HomeIcon from '@lucide/svelte/icons/house';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ListIcon from '@lucide/svelte/icons/list';
	import Minimize2Icon from '@lucide/svelte/icons/minimize-2';
	import MinusIcon from '@lucide/svelte/icons/minus';
	import PinIcon from '@lucide/svelte/icons/pin';
	import PinOffIcon from '@lucide/svelte/icons/pin-off';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import SquareIcon from '@lucide/svelte/icons/square';
	import XIcon from '@lucide/svelte/icons/x';
	import { onMount } from 'svelte';

	const isDesktop = Boolean(window.__TAURI_INTERNALS__);
	const { mainWindow } = desktopRpc;

	let maximized = $state(false);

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
	const isSidebarMode = $derived(settings.value['ui.layoutMode'] === 'sidebar');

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

	const isPinned = $derived(settings.value['system.alwaysOnTop'] === 'Always');
	function togglePin() {
		settings.updateKey('system.alwaysOnTop', isPinned ? 'Never' : 'Always');
	}
</script>

<!-- AppTitlebar stays at z-30 so z-40 dialogs and right-side sheets dim it properly -->
<header
	class={cn(
		'sticky top-0 z-30 flex h-[38px] w-full shrink-0 select-none items-stretch',
		isSidebarMode
			? 'bg-background/85 backdrop-blur-sm'
			: 'border-b border-border/80 bg-sidebar/95 backdrop-blur-sm',
	)}
>
	<!-- Left: mobile drawer trigger in sidebar mode; single brand+LED + inline nav in header mode -->
	<div class="flex min-w-0 items-center gap-1.5 pl-2 pr-1">
		{#if isSidebarMode}
			<Sidebar.Trigger class="size-7 shrink-0 md:hidden" />
		{:else}
			<AsrStatusPopover align="start" side="bottom">
				{#snippet trigger({ props, status, statusLabel })}
					<button
						{...props}
						type="button"
						title={statusLabel}
						aria-label={`voice-ime — ${statusLabel}`}
						class="flex shrink-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent/70"
					>
						<VoiceImeLogo {status} class="size-[22px] shrink-0" />
						<span
							class="hidden font-semibold tracking-tight sm:inline"
							data-no-translate
						>
							voice-ime
						</span>
					</button>
				{/snippet}
			</AsrStatusPopover>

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

	<!-- Center: frameless Tauri window drag region + live recording indicator -->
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

	<!-- Right: hover-to-expand search + quiet utility icons + Windows 11 caption controls -->
	<div class="flex items-center gap-1 pr-1">
		<!-- Compact Magnifier that smoothly expands into search pill on hover/focus -->
		<button
			type="button"
			onclick={() => commandPalette.open()}
			title="Command Palette (Ctrl+K)"
			aria-label="Command Palette"
			class="group/search hidden h-7 w-7 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-lg border border-transparent bg-transparent px-[7px] text-xs text-muted-foreground transition-[width,background-color,border-color,padding,color] duration-200 ease-out hover:w-[172px] hover:border-border/80 hover:bg-card hover:px-2.5 hover:text-foreground hover:shadow-2xs focus-visible:w-[172px] focus-visible:border-border/80 focus-visible:bg-card focus-visible:px-2.5 focus-visible:text-foreground sm:inline-flex"
		>
			<SearchIcon class="size-3.5 shrink-0" />
			<span
				class="flex-1 truncate text-left text-[11.5px] text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/search:opacity-100 group-focus-visible/search:opacity-100"
			>
				Search commands...
			</span>
			<Kbd.Root
				class="h-4 shrink-0 px-1 text-[10px] font-medium opacity-0 transition-opacity duration-150 group-hover/search:opacity-100 group-focus-visible/search:opacity-100"
				data-no-translate
			>
				Ctrl K
			</Kbd.Root>
		</button>

		<!-- Available Update Pill -->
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
				class="inline-flex h-7 items-center gap-1.5 rounded-lg border border-foreground/20 bg-accent/80 px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
			>
				<ArrowUpCircleIcon class="size-3.5 shrink-0" />
				<span data-no-translate>v{updaterState.availableUpdate.version}</span>
			</button>
		{/if}

		<!-- Notification History button -->
		<button
			type="button"
			title="Notification History"
			aria-label="Notification History"
			onclick={() => (notificationLog.isOpen = true)}
			class="relative inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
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
					'inline-flex size-7 items-center justify-center rounded-lg transition-colors',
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
				class="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<Minimize2Icon class="size-3.5" />
			</button>
		{/if}
	</div>

	{#if isDesktop}
		<div class="my-2.5 w-px shrink-0 bg-border/80"></div>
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
