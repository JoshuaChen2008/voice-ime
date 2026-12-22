import type { UpdateInfo } from '$lib/services/desktop/updater';

export type UpdaterCheckStatus = 'idle' | 'up-to-date' | 'available' | 'error';

export const updaterState = (() => {
	let availableUpdate = $state<UpdateInfo | null>(null);
	let checking = $state(false);
	let lastStatus = $state<UpdaterCheckStatus>('idle');
	let lastError = $state<string | null>(null);
	let currentVersion = $state<string | null>(null);

	return {
		get availableUpdate() {
			return availableUpdate;
		},
		set availableUpdate(value: UpdateInfo | null) {
			availableUpdate = value;
		},
		get checking() {
			return checking;
		},
		set checking(value: boolean) {
			checking = value;
		},
		get lastStatus() {
			return lastStatus;
		},
		set lastStatus(value: UpdaterCheckStatus) {
			lastStatus = value;
		},
		get lastError() {
			return lastError;
		},
		set lastError(value: string | null) {
			lastError = value;
		},
		get currentVersion() {
			return currentVersion;
		},
		set currentVersion(value: string | null) {
			currentVersion = value;
		},
	};
})();
