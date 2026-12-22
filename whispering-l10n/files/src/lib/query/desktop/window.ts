import { Ok, trySync } from 'wellcrafted/result';
import { desktopServices } from '$lib/services';
import { settings } from '$lib/stores/settings.svelte';
import { vadRecorder } from '$lib/stores/vad-recorder.svelte';
import { commands } from '../isomorphic/actions';
import { notify } from '../isomorphic/notify';
import { recorder } from '../isomorphic/recorder';

async function control(
	operation: ReturnType<typeof desktopServices.window.show>,
) {
	const { error } = await operation;
	if (error)
		void notify.error.execute({
			title: '窗口操作失败',
			description: error.message,
		});
}

async function showOnStartup() {
	const preference = settings.value['system.startMinimized'];
	if (preference === 'always') return;
	if (
		preference === 'autostart' &&
		(await desktopServices.window.wasAutostarted()).data
	)
		return;
	await control(desktopServices.window.show());
}

const hintKey = 'whispering-tray-hint-shown';
let hinted = false;
function showTrayHint() {
	if (hinted) return;
	hinted = true;
	const { data: shown } = trySync({
		try: () => localStorage.getItem(hintKey),
		catch: () => Ok(null),
	});
	if (shown) return;
	// Closing the window leaves the global microphone shortcuts active. Respect
	// disabled channels and retain the notice in the shared notification history.
	void notify.warning.execute({
		title: 'Whispering 仍在系统托盘中运行',
		description:
			'单击托盘图标可重新打开主窗口。要完全退出，请右键单击图标，选择“退出 Whispering”。',
		silent: true,
	});
	trySync({
		try: () => localStorage.setItem(hintKey, '1'),
		catch: () => Ok(undefined),
	});
}

async function quit() {
	const { data, error } = await recorder.getRecorderState.fetch();
	if (error || data === 'RECORDING' || vadRecorder.state !== 'IDLE') {
		await control(desktopServices.window.show());
		const result = await desktopServices.window.confirmQuit();
		if (!result.data) return;
		if (data === 'RECORDING')
			await commands.cancelManualRecording.execute(undefined);
		if (vadRecorder.state !== 'IDLE')
			await commands.stopVadRecording.execute(undefined);
	}
	await control(desktopServices.window.quit());
}

let trayAvailable = false;

export const mainWindow = {
	showOnStartup,
	setTrayAvailable(available: boolean) {
		trayAvailable = available;
	},
	show: () => control(desktopServices.window.show()),
	hide: () =>
		control(
			trayAvailable
				? desktopServices.window.hide()
				: desktopServices.window.minimize(),
		),
	minimize: () => control(desktopServices.window.minimize()),
	toggleMaximize: () => control(desktopServices.window.toggleMaximize()),
	close: () => control(desktopServices.window.close()),
	quit,
	setCloseBehavior: (toTray: boolean) =>
		control(desktopServices.window.setCloseBehavior(toTray)),
	setDarkMode: (dark: boolean) =>
		control(desktopServices.window.setDarkMode(dark)),
	listenForHide: () => desktopServices.window.onHidden(showTrayHint),
	watchMaximized: (update: (maximized: boolean) => void) => {
		const refresh = async () => {
			const { data } = await desktopServices.window.isMaximized();
			update(data ?? false);
		};
		void refresh();
		return desktopServices.window.onResized(refresh);
	},
	version: () => desktopServices.window.version(),
	isAnalyticsEnabled: () => desktopServices.window.isAnalyticsEnabled(),
};
