import { type } from 'arktype';
import matter from 'gray-matter';
import type { Recording } from './models';

/**
 * Schema validator for Recording front matter (everything except transcribedText).
 */
export const RecordingFrontMatter = type({
	id: 'string',
	title: 'string',
	subtitle: 'string',
	timestamp: 'string',
	createdAt: 'string',
	updatedAt: 'string',
	transcriptionStatus: '"UNPROCESSED" | "TRANSCRIBING" | "DONE" | "FAILED"',
	'activeApp?': 'string',
	'appTier?':
		'"coding_terminal" | "agent_chat" | "chat_social" | "note_writing" | "browser_general" | "unknown"',
	'windowTitle?': 'string',
});

export type RecordingFrontMatter = typeof RecordingFrontMatter.infer;

/**
 * Convert Recording to markdown format (frontmatter + body).
 * Omits undefined optional fields so js-yaml never throws YAMLException.
 */
export function recordingToMarkdown(recording: Recording): string {
	const { transcribedText, activeApp, appTier, windowTitle, ...required } =
		recording;
	const frontMatter: RecordingFrontMatter = {
		...required,
		...(activeApp ? { activeApp } : {}),
		...(appTier ? { appTier } : {}),
		...(windowTitle ? { windowTitle } : {}),
	};
	return matter.stringify(transcribedText ?? '', frontMatter);
}

/**
 * Convert validated markdown frontmatter + body to Recording.
 */
export function markdownToRecording({
	frontMatter,
	body,
}: {
	frontMatter: RecordingFrontMatter;
	body: string;
}): Recording {
	return {
		...frontMatter,
		transcribedText: body,
	};
}

/**
 * Parse markdown file content into a validated Recording (returns null if invalid).
 */
export function parseRecordingMarkdown(content: string): Recording | null {
	const { data, content: body } = matter(content);
	const frontMatter = RecordingFrontMatter(data);
	if (frontMatter instanceof type.errors) {
		return null;
	}
	return markdownToRecording({ frontMatter, body });
}
