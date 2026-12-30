import { onMount } from 'svelte';
import { desktopServices } from '$lib/services';
import type { AsrStatus } from '$lib/services/desktop/asr';
import { settings } from '$lib/stores/settings.svelte';
import { notify } from '../isomorphic/notify';

export function isLocalSpeachesUrl(url: string): boolean {
	return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(
		url.trim(),
	);
}

// Remote Speaches servers aren't managed by this client. The tray can still control
// the local default server without ever forwarding health or unload to a remote URL.
function localBaseUrl() {
	const url = settings.value['transcription.speaches.baseUrl'].trim();
	return isLocalSpeachesUrl(url) ? url : undefined;
}

function selectedLocalModelId() {
	const model = settings.value['transcription.speaches.modelId'].trim();
	return model || undefined;
}

let status = $state.raw<AsrStatus>();
let pending = $state<'start' | 'restart' | 'stop' | 'unload' | null>(null);
let revision = 0;

async function refresh(baseUrl = localBaseUrl()) {
	const request = ++revision;
	const { data, error } = await desktopServices.asr.status(baseUrl);
	if (request !== revision || baseUrl !== localBaseUrl()) return;
	if (error) {
		console.warn('ASR status unavailable', error);
		return;
	}
	status = data;
}

async function run(action: NonNullable<typeof pending>) {
	if (pending) return;
	pending = action;
	++revision;
	const url = localBaseUrl();
	const modelId = selectedLocalModelId();
	const { error } =
		action === 'start' || action === 'restart'
			? await desktopServices.asr[action](url, modelId)
			: action === 'unload'
				? await desktopServices.asr.unload(url)
				: await desktopServices.asr.stop();
	if (error) {
		void notify.error.execute({
			title: '本地 ASR 操作失败',
			description: error.message,
		});
	}
	await refresh();
	pending = null;
}

async function setStopOnExit(enabled: boolean) {
	const { error } = await desktopServices.asr.setStopOnExit(enabled);
	if (error) {
		void notify.error.execute({
			title: '无法设置本地 ASR 退出行为',
			description: error.message,
		});
	}
	return !error;
}

function sync() {
	const baseUrl = $derived(localBaseUrl());
	const stopOnExit = $derived(settings.value['system.asrStopOnExit']);
	let initialPolicy: Promise<boolean> | undefined;
	$effect(() => {
		initialPolicy = setStopOnExit(stopOnExit);
	});

	onMount(() => {
		if (
			settings.value['transcription.selectedTranscriptionService'] !==
				'speaches' ||
			!settings.value['system.asrAutoStart'] ||
			!baseUrl
		)
			return;
		// Apply the exit policy before creating the Windows Job Object.
		void (initialPolicy ?? setStopOnExit(stopOnExit)).then((applied) => {
			if (applied) void run('start');
		});
	});

	$effect(() => {
		const url = baseUrl;
		let generation = 0;
		let timer: ReturnType<typeof setTimeout>;
		async function poll() {
			const current = ++generation;
			clearTimeout(timer);
			await refresh(url);
			const { data: visible } = await desktopServices.window.isVisible();
			if (current === generation)
				timer = setTimeout(poll, visible ? 10_000 : 45_000);
		}
		void poll();
		window.addEventListener('focus', poll);
		return () => {
			generation++;
			clearTimeout(timer);
			window.removeEventListener('focus', poll);
		};
	});
}

export const asr = {
	get status() {
		return status;
	},
	get pending() {
		return pending;
	},
	sync,
	refresh,
	start: () => run('start'),
	restart: () => run('restart'),
	stop: () => run('stop'),
	unload: () => run('unload'),
};
