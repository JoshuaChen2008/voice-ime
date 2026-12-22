import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ask } from '@tauri-apps/plugin-dialog';
import { createTaggedError, extractErrorMessage } from 'wellcrafted/error';
import { tryAsync } from 'wellcrafted/result';

const { WindowServiceErr } = createTaggedError('WindowServiceError');

function run<T>(operation: () => Promise<T>) {
	return tryAsync({
		try: operation,
		catch: (error) => WindowServiceErr({ message: extractErrorMessage(error) }),
	});
}

export const WindowServiceLive = {
	show: () => run(() => invoke<void>('show_main_window')),
	hide: () => run(() => invoke<void>('hide_main_window')),
	quit: () => run(() => invoke<void>('app_quit')),
	confirmQuit: () =>
		run(() =>
			ask('录音尚未结束。取消录音并退出 Whispering 吗？', {
				kind: 'warning',
				okLabel: '取消录音并退出',
				cancelLabel: '继续录音',
			}),
		),
	minimize: () => run(() => getCurrentWindow().minimize()),
	toggleMaximize: () => run(() => getCurrentWindow().toggleMaximize()),
	isMaximized: () => run(() => getCurrentWindow().isMaximized()),
	isVisible: () =>
		run(async () => {
			const win = getCurrentWindow();
			return (await win.isVisible()) && !(await win.isMinimized());
		}),
	close: () => run(() => getCurrentWindow().close()),
	setCloseBehavior: (closeToTray: boolean) =>
		run(() => invoke<void>('set_close_behavior', { closeToTray })),
	setDarkMode: (dark: boolean) =>
		run(() => invoke<void>('set_window_dark_mode', { dark })),
	wasAutostarted: () => run(() => invoke<boolean>('was_launched_by_autostart')),
	onHidden: (handler: () => void) =>
		run(() => getCurrentWindow().listen('main-window-hidden-to-tray', handler)),
	onResized: (handler: () => void) =>
		run(() => getCurrentWindow().onResized(handler)),
	version: () => run(getVersion),
	isAnalyticsEnabled: () => run(() => invoke<boolean>('is_analytics_enabled')),
};
