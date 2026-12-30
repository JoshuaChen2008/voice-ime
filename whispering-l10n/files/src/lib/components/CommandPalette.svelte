<script module lang="ts">
	const commandPalette = (() => {
		let isOpen = $state(false);
		return {
			get isOpen() {
				return isOpen;
			},
			set isOpen(value: boolean) {
				isOpen = value;
			},
			open: () => {
				isOpen = true;
			},
			close: () => {
				isOpen = false;
			},
			toggle: () => {
				isOpen = !isOpen;
			},
		};
	})();

	export { commandPalette };
</script>

<script lang="ts">
	import { goto } from '$app/navigation';
	import { notificationLog } from '$lib/components/NotificationLog.svelte';
	import { PATHS } from '$lib/constants/paths';
	import { desktopRpc, rpc } from '$lib/query';
	import { settings } from '$lib/stores/settings.svelte';
	import { lastDictation } from '$lib/stores/last-dictation.svelte';
	import * as Command from '@epicenter/ui/command';
	import { createQuery } from '@tanstack/svelte-query';
	import ArrowUpCircleIcon from '@lucide/svelte/icons/arrow-up-circle';
	import BellIcon from '@lucide/svelte/icons/bell';
	import BookMarkedIcon from '@lucide/svelte/icons/book-marked';
	import CheckIcon from '@lucide/svelte/icons/check';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
	import HomeIcon from '@lucide/svelte/icons/house';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import KeyboardIcon from '@lucide/svelte/icons/keyboard';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ListIcon from '@lucide/svelte/icons/list';
	import MicIcon from '@lucide/svelte/icons/mic';
	import Minimize2Icon from '@lucide/svelte/icons/minimize-2';
	import MonitorIcon from '@lucide/svelte/icons/monitor';
	import MoonIcon from '@lucide/svelte/icons/moon';
	import PinIcon from '@lucide/svelte/icons/pin';
	import PlayIcon from '@lucide/svelte/icons/play';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import SunIcon from '@lucide/svelte/icons/sun';
	import Volume2Icon from '@lucide/svelte/icons/volume-2';
	import WandIcon from '@lucide/svelte/icons/wand';
	import { setMode } from 'mode-watcher';
	import { Ok, tryAsync } from 'wellcrafted/result';
	import { checkForUpdates } from '$routes/(app)/_layout-utils/check-for-updates';

	const transformationsQuery = createQuery(
		() => rpc.db.transformations.getAll.options,
	);
	const transformations = $derived(transformationsQuery.data ?? []);
	const selectedTransformationId = $derived(
		settings.value['transformations.selectedTransformationId'],
	);
	const isDesktop = Boolean(window.__TAURI_INTERNALS__);

	function runAndClose(fn: () => void | Promise<unknown>) {
		commandPalette.close();
		void fn();
	}

	async function openDataFolder() {
		if (!window.__TAURI_INTERNALS__) return;
		await tryAsync({
			try: async () => {
				const { exists, mkdir } = await import('@tauri-apps/plugin-fs');
				const { openPath } = await import('@tauri-apps/plugin-opener');
				const folderPath = await PATHS.DB.ROOT();
				if (!(await exists(folderPath))) {
					await mkdir(folderPath, { recursive: true });
				}
				await openPath(folderPath);
			},
			catch: (error) => {
				rpc.notify.error.execute({
					title: 'Failed to open folder',
					description: error instanceof Error ? error.message : 'Unknown error',
				});
				return Ok(undefined);
			},
		});
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.defaultPrevented) return;
		if (
			(e.ctrlKey || e.metaKey) &&
			!e.altKey &&
			e.key.toLowerCase() === 'k'
		) {
			if (document.querySelector('[data-shortcut-recorder]')) return;
			e.preventDefault();
			commandPalette.toggle();
		}
	}

	const navRoutes = [
		{
			label: 'Home',
			href: '/',
			icon: HomeIcon,
			keywords: 'console main start 首页 控制台 主页',
		},
		{
			label: 'Recordings',
			href: '/recordings',
			icon: ListIcon,
			keywords: 'history transcripts audio 录音 记录 历史 转写',
		},
		{
			label: 'Polish Modes',
			href: '/transformations',
			icon: LayersIcon,
			keywords: 'post-processing polish prompts mode 后处理 润色 模式 提示词 流程',
		},
		{
			label: 'Dictionary',
			href: '/dictionary',
			icon: BookMarkedIcon,
			keywords: 'hotwords terms vocabulary 热词库 词典 术语',
		},
		{
			label: 'General Settings',
			href: '/settings',
			icon: SettingsIcon,
			keywords: 'preferences general 设置 常规 通用 偏好',
		},
		{
			label: 'Recording Settings',
			href: '/settings/recording',
			icon: MicIcon,
			keywords: 'microphone cpal ffmpeg device 录音设置 麦克风 设备',
		},
		{
			label: 'Voice Transcription',
			href: '/settings/transcription',
			icon: SparklesIcon,
			keywords: 'asr speaches model language 转写 语音转写 模型 语言 语音识别',
		},
		{
			label: 'Context & Privacy',
			href: '/settings/context',
			icon: ShieldIcon,
			keywords: 'context privacy routing punctuation ocr 上下文 隐私 场景 标点',
		},
		{
			label: 'API Configuration',
			href: '/settings/api-keys',
			icon: KeyRoundIcon,
			keywords: 'credentials token deepseek openai anthropic gemini provider model card relay 密钥 接口 模型 配置 中转 api',
		},
		{
			label: 'Sound & Notifications',
			href: '/settings/sound',
			icon: Volume2Icon,
			keywords: 'audio alert toast mute volume 提示音 通知 声音 音量 静音',
		},
		{
			label: isDesktop ? 'Global Shortcuts' : 'Local Shortcuts',
			href: isDesktop ? '/settings/shortcuts/global' : '/settings/shortcuts/local',
			icon: KeyboardIcon,
			keywords: 'hotkeys keybindings push to talk 快捷键 全局 按住说话',
		},
		{
			label: 'Privacy & Analytics',
			href: '/settings/analytics',
			icon: ShieldIcon,
			keywords: 'privacy analytics telemetry 隐私 统计 遥测',
		},
	] as const;

	const asrStatus = $derived(isDesktop ? desktopRpc.asr.status : undefined);
	const asrExternal = $derived(
		asrStatus?.state === 'running' && !asrStatus.managed,
	);
	const asrBusy = $derived(
		isDesktop &&
			(desktopRpc.asr.pending !== null || asrStatus?.state === 'starting'),
	);
</script>

<svelte:window onkeydown={handleKeydown} />

<Command.Dialog
	bind:open={commandPalette.isOpen}
	title="Command Palette"
	description="Jump to pages, switch transformations, or control local ASR"
>
	<Command.Input placeholder="Search commands, pages, transformations..." />
	<Command.List class="max-h-[420px]">
		<Command.Empty>No results found.</Command.Empty>

		<Command.Group heading="Navigation">
			{#each navRoutes as route (route.href)}
				{@const Icon = route.icon}
				<Command.Item
					value={`nav ${route.label} ${route.keywords}`}
					onSelect={() => runAndClose(() => goto(route.href))}
				>
					<Icon class="size-4 text-muted-foreground" />
					<span>{route.label}</span>
				</Command.Item>
			{/each}
		</Command.Group>

		<Command.Separator />

		<Command.Group heading="Transformations">
			<Command.Item
				value="transformation raw transcript only disable post-processing none 原文 直出 停用后处理 润色"
				onSelect={() =>
					runAndClose(() =>
						settings.updateKey('transformations.selectedTransformationId', null),
					)}
			>
				<WandIcon class="size-4 text-muted-foreground" />
				<span class="flex-1 truncate">
					Raw transcript only (disable post-processing)
				</span>
				{#if selectedTransformationId === null}
					<CheckIcon class="size-4 text-emerald-500" />
				{/if}
			</Command.Item>
			{#each transformations as transformation (transformation.id)}
				{@const isSelected = selectedTransformationId === transformation.id}
				<Command.Item
					value={`transformation ${transformation.title} ${transformation.description} ${transformation.id}`}
					onSelect={() =>
						runAndClose(() =>
							settings.updateKey(
								'transformations.selectedTransformationId',
								transformation.id,
							),
						)}
				>
					<SparklesIcon class="size-4 text-muted-foreground" />
					<span class="flex-1 truncate" data-no-translate>
						{transformation.title || transformation.id}
					</span>
					{#if isSelected}
						<CheckIcon class="size-4 text-emerald-500" />
					{/if}
				</Command.Item>
			{/each}
		</Command.Group>

		{#if isDesktop}
			<Command.Separator />
			<Command.Group heading="Local ASR & Tools">
				<Command.Item
					value="asr start restart local server cohere 本地 启动 重启 服务 语音识别"
					disabled={asrBusy || asrExternal}
					onSelect={() => runAndClose(() => desktopRpc.asr.restart())}
				>
					{#if asrStatus?.managed}
						<RotateCwIcon class="size-4 text-muted-foreground" />
						<span>Restart Local ASR</span>
					{:else}
						<PlayIcon class="size-4 text-muted-foreground" />
						<span>Start Local ASR</span>
					{/if}
				</Command.Item>
				<Command.Item
					value="asr unload vram gpu memory release 释放 显存 卸载 模型"
					disabled={asrBusy || !asrStatus?.loadedModel}
					onSelect={() => runAndClose(() => desktopRpc.asr.unload())}
				>
					<CpuIcon class="size-4 text-muted-foreground" />
					<span>Unload ASR VRAM</span>
				</Command.Item>
				<Command.Item
					value="quick correct last dictation hotword dictionary fix term 快速 纠正 上次 听写 热词 纠错"
					onSelect={() => runAndClose(() => lastDictation.openQuickCorrect())}
				>
					<BookMarkedIcon class="size-4 text-muted-foreground" />
					<span>Quick-Correct Last Dictation</span>
				</Command.Item>
				<Command.Item
					value="open data folder explorer recordings directory 打开 数据目录 文件夹"
					onSelect={() => runAndClose(openDataFolder)}
				>
					<FolderOpenIcon class="size-4 text-muted-foreground" />
					<span>Open Data Folder</span>
				</Command.Item>
				<Command.Item
					value="update upgrade version release github 检查 更新 升级 版本"
					onSelect={() => runAndClose(() => checkForUpdates({ silent: false }))}
				>
					<ArrowUpCircleIcon class="size-4 text-muted-foreground" />
					<span>Check for Updates</span>
				</Command.Item>
			</Command.Group>
		{/if}

		<Command.Separator />

		<Command.Group heading="Appearance & Window">
			<Command.Item
				value="theme light mode appearance 浅色 亮色 主题 外观"
				onSelect={() => runAndClose(() => setMode('light'))}
			>
				<SunIcon class="size-4 text-muted-foreground" />
				<span>Light theme</span>
			</Command.Item>
			<Command.Item
				value="theme dark mode appearance 深色 暗色 夜间 主题 外观"
				onSelect={() => runAndClose(() => setMode('dark'))}
			>
				<MoonIcon class="size-4 text-muted-foreground" />
				<span>Dark theme</span>
			</Command.Item>
			<Command.Item
				value="theme system auto mode appearance 跟随系统 自动 主题 外观"
				onSelect={() => runAndClose(() => setMode('system'))}
			>
				<MonitorIcon class="size-4 text-muted-foreground" />
				<span>System theme</span>
			</Command.Item>
			{#if isDesktop}
				<Command.Item
					value="window always on top pin toggle 窗口 置顶 固定"
					onSelect={() =>
						runAndClose(() =>
							settings.updateKey(
								'system.alwaysOnTop',
								settings.value['system.alwaysOnTop'] === 'Always'
									? 'Never'
									: 'Always',
							),
						)}
				>
					<PinIcon class="size-4 text-muted-foreground" />
					<span>Toggle Always on Top</span>
				</Command.Item>
			{/if}
			<Command.Item
				value="notifications history log alerts 通知 历史 日志 提醒"
				onSelect={() =>
					runAndClose(() => {
						notificationLog.isOpen = true;
					})}
			>
				<BellIcon class="size-4 text-muted-foreground" />
				<span>Open Notification History</span>
			</Command.Item>
			{#if isDesktop}
				<Command.Item
					value="hide minimize tray window 隐藏 最小化 托盘 后台"
					onSelect={() => runAndClose(() => desktopRpc.mainWindow.hide())}
				>
					<Minimize2Icon class="size-4 text-muted-foreground" />
					<span>Hide to Tray</span>
				</Command.Item>
			{/if}
		</Command.Group>
	</Command.List>
</Command.Dialog>
