import { nanoid } from 'nanoid/non-secure';
import type { TranscriptionServiceId } from '../transcription/registry';
import { isZhLocale, type TranscriptionProfile } from './types';

const IS_WINDOWS_RUNTIME =
	typeof navigator !== 'undefined' &&
	/win/i.test(navigator.platform || navigator.userAgent || '');

export type TranscriptionPresetKind = 'local' | 'remote' | 'cloud';

export type TranscriptionPreset = {
	id: string;
	label: string;
	defaultName: string;
	defaultNameZh: string;
	monogram: string;
	kind: TranscriptionPresetKind;
	serviceId: TranscriptionServiceId;
	baseUrl: string;
	modelId: string;
	modelPath: string;
	description: string;
	supportsHotwordBias?: boolean;
};

const ALL_TRANSCRIPTION_PRESETS: readonly TranscriptionPreset[] = [
	{
		id: 'local-qwen3',
		label: 'Local Qwen3-ASR',
		defaultName: 'Local Qwen3-ASR 1.7B',
		defaultNameZh: '本地 Qwen3-ASR 1.7B',
		monogram: 'Q3',
		kind: 'local',
		serviceId: 'speaches',
		baseUrl: 'http://127.0.0.1:8178',
		modelId: 'qwen3-asr-1.7b',
		modelPath: '',
		description:
			'Accurate Chinese & bilingual dictation with personal dictionary support',
		supportsHotwordBias: true,
	},
	{
		id: 'local-cohere',
		label: 'Local Cohere 2.0',
		defaultName: 'Local Cohere 2.0',
		defaultNameZh: '本地 Cohere 2.0',
		monogram: 'C2',
		kind: 'local',
		serviceId: 'speaches',
		baseUrl: 'http://127.0.0.1:8178',
		modelId: 'cohere-transcribe-2.0',
		modelPath: '',
		description: 'Multilingual local model suited for longer utterances',
	},
	{
		id: 'remote-speaches',
		label: 'Remote Self-Hosted',
		defaultName: 'Remote Self-Hosted ASR',
		defaultNameZh: '远程自建转写',
		monogram: 'SR',
		kind: 'remote',
		serviceId: 'speaches',
		baseUrl: '',
		modelId: 'qwen3-asr-1.7b',
		modelPath: '',
		description: 'Connect to a compatible LAN or remote transcription server',
		supportsHotwordBias: true,
	},
	{
		id: 'openai-whisper',
		label: 'OpenAI Whisper',
		defaultName: 'OpenAI Whisper',
		defaultNameZh: 'OpenAI Whisper',
		monogram: 'OA',
		kind: 'cloud',
		serviceId: 'OpenAI',
		baseUrl: '',
		modelId: 'gpt-4o-mini-transcribe',
		modelPath: '',
		description: 'Use OpenAI cloud speech recognition API',
	},
	{
		id: 'groq-whisper',
		label: 'Groq Whisper',
		defaultName: 'Groq Whisper',
		defaultNameZh: 'Groq Whisper',
		monogram: 'GQ',
		kind: 'cloud',
		serviceId: 'Groq',
		baseUrl: '',
		modelId: 'whisper-large-v3-turbo',
		modelPath: '',
		description: 'Use Groq cloud speech recognition API',
	},
	{
		id: 'deepgram',
		label: 'Deepgram',
		defaultName: 'Deepgram',
		defaultNameZh: 'Deepgram',
		monogram: 'DG',
		kind: 'cloud',
		serviceId: 'Deepgram',
		baseUrl: '',
		modelId: 'nova-3',
		modelPath: '',
		description: 'Use Deepgram cloud speech recognition API',
	},
	{
		id: 'mistral',
		label: 'Mistral Voxtral',
		defaultName: 'Mistral Voxtral',
		defaultNameZh: 'Mistral Voxtral',
		monogram: 'MS',
		kind: 'cloud',
		serviceId: 'Mistral',
		baseUrl: '',
		modelId: 'voxtral-mini-latest',
		modelPath: '',
		description: 'Use Mistral Voxtral cloud speech API',
	},
	{
		id: 'elevenlabs',
		label: 'ElevenLabs Scribe',
		defaultName: 'ElevenLabs Scribe',
		defaultNameZh: 'ElevenLabs Scribe',
		monogram: 'EL',
		kind: 'cloud',
		serviceId: 'ElevenLabs',
		baseUrl: '',
		modelId: 'scribe_v1',
		modelPath: '',
		description: 'Use ElevenLabs Scribe cloud speech API',
	},
	{
		id: 'local-parakeet',
		label: 'Local Parakeet',
		defaultName: 'Local Parakeet',
		defaultNameZh: '本地 Parakeet',
		monogram: 'PK',
		kind: 'local',
		serviceId: 'parakeet',
		baseUrl: '',
		modelId: '',
		modelPath: '',
		description: 'Offline NVIDIA NeMo model directory on this device',
	},
	...(IS_WINDOWS_RUNTIME
		? []
		: [
				{
					id: 'local-whispercpp',
					label: 'Local Whisper C++',
					defaultName: 'Local Whisper C++',
					defaultNameZh: '本地 Whisper C++',
					monogram: 'WC',
					kind: 'local' as const,
					serviceId: 'whispercpp' as const,
					baseUrl: '',
					modelId: '',
					modelPath: '',
					description: 'Offline GGML/GGUF Whisper model file on this device',
				},
				{
					id: 'local-moonshine',
					label: 'Local Moonshine',
					defaultName: 'Local Moonshine',
					defaultNameZh: '本地 Moonshine',
					monogram: 'MN',
					kind: 'local' as const,
					serviceId: 'moonshine' as const,
					baseUrl: '',
					modelId: '',
					modelPath: '',
					description: 'Lightweight offline ONNX English model directory',
				},
			]),
	{
		id: 'blank-custom',
		label: 'Blank Custom',
		defaultName: 'Custom Transcription',
		defaultNameZh: '自定义转写',
		monogram: 'CF',
		kind: 'remote',
		serviceId: 'speaches',
		baseUrl: '',
		modelId: '',
		modelPath: '',
		description: 'Manually enter any compatible transcription endpoint and model',
	},
];

export const TRANSCRIPTION_PRESETS: readonly TranscriptionPreset[] =
	ALL_TRANSCRIPTION_PRESETS;

export function getTranscriptionPreset(
	presetId: string | undefined,
): TranscriptionPreset | undefined {
	if (!presetId) return undefined;
	return TRANSCRIPTION_PRESETS.find((preset) => preset.id === presetId);
}

export function createUniqueProfileName(
	baseName: string,
	existingProfiles: readonly Pick<TranscriptionProfile, 'name'>[],
): string {
	const trimmed = baseName.trim() || (isZhLocale() ? '自定义转写' : 'Custom Transcription');
	const existingNames = new Set(
		existingProfiles.map((profile) => profile.name.trim().toLowerCase()),
	);
	if (!existingNames.has(trimmed.toLowerCase())) {
		return trimmed;
	}
	let index = 2;
	while (existingNames.has(`${trimmed} #${index}`.toLowerCase())) {
		index += 1;
	}
	return `${trimmed} #${index}`;
}

export function createProfileFromPreset(
	preset: TranscriptionPreset,
	existingProfiles: readonly Pick<TranscriptionProfile, 'name'>[] = [],
	now = new Date().toISOString(),
	useZh = isZhLocale(),
): TranscriptionProfile {
	const baseName = useZh ? preset.defaultNameZh : preset.defaultName;
	return {
		id: nanoid(),
		name: createUniqueProfileName(baseName, existingProfiles),
		presetId: preset.id,
		serviceId: preset.serviceId,
		baseUrl: preset.baseUrl,
		modelId: preset.modelId,
		modelPath: preset.modelPath,
		apiKey: '',
		note: '',
		createdAt: now,
		updatedAt: now,
	};
}
