import type { AppContextTier } from './types';

const FRIENDLY_APP_NAMES: Record<string, string> = {
	'code.exe': 'Visual Studio Code',
	'code - insiders.exe': 'VS Code Insiders',
	'cursor.exe': 'Cursor',
	'windsurf.exe': 'Windsurf',
	'zed.exe': 'Zed',
	'antigravity.exe': 'Antigravity',
	'devenv.exe': 'Visual Studio',
	'idea64.exe': 'IntelliJ IDEA',
	'pycharm64.exe': 'PyCharm',
	'webstorm64.exe': 'WebStorm',
	'goland64.exe': 'GoLand',
	'clion64.exe': 'CLion',
	'rider64.exe': 'Rider',
	'rustrover64.exe': 'RustRover',
	'windowsterminal.exe': 'Windows Terminal',
	'wt.exe': 'Windows Terminal',
	'powershell.exe': 'PowerShell',
	'pwsh.exe': 'PowerShell',
	'cmd.exe': 'Command Prompt',
	'conemu64.exe': 'ConEmu',
	'mintty.exe': 'Git Bash',
	'wezterm-gui.exe': 'WezTerm',
	'alacritty.exe': 'Alacritty',
	'kitty.exe': 'Kitty',
	'tabby.exe': 'Tabby',
	'hyper.exe': 'Hyper',
	'claude.exe': 'Claude',
	'codex.exe': 'Codex',
	'orca.exe': 'Orca',
	'sublime_text.exe': 'Sublime Text',
	'nvim-qt.exe': 'Neovim',
	'gvim.exe': 'Vim',
	'feishu.exe': 'Feishu',
	'lark.exe': 'Lark',
	'telegram.exe': 'Telegram',
	'chatgpt.exe': 'ChatGPT',
	'doubao.exe': 'Doubao',
	'kimi.exe': 'Kimi',
	'yuanbao.exe': 'Yuanbao',
	'cherry studio.exe': 'Cherry Studio',
	'chatbox.exe': 'Chatbox',
	'wechat.exe': 'WeChat',
	'weixin.exe': 'Weixin',
	'qq.exe': 'QQ',
	'tim.exe': 'TIM',
	'dingtalk.exe': 'DingTalk',
	'wxwork.exe': 'WeCom',
	'slack.exe': 'Slack',
	'discord.exe': 'Discord',
	'whatsapp.exe': 'WhatsApp',
	'ms-teams.exe': 'Microsoft Teams',
	'teams.exe': 'Microsoft Teams',
	'obsidian.exe': 'Obsidian',
	'notion.exe': 'Notion',
	'typora.exe': 'Typora',
	'logseq.exe': 'Logseq',
	'winword.exe': 'Microsoft Word',
	'wps.exe': 'WPS Office',
	'outlook.exe': 'Outlook',
	'olk.exe': 'Outlook',
	'onenote.exe': 'OneNote',
	'notepad.exe': 'Notepad',
	'notepad++.exe': 'Notepad++',
	'yuque.exe': 'Yuque',
	'siyuan.exe': 'SiYuan',
	'craft.exe': 'Craft',
	'thunderbird.exe': 'Thunderbird',
	'chrome.exe': 'Google Chrome',
	'msedge.exe': 'Microsoft Edge',
	'firefox.exe': 'Firefox',
	'brave.exe': 'Brave',
	'arc.exe': 'Arc',
	'vivaldi.exe': 'Vivaldi',
	'opera.exe': 'Opera',
	'360chrome.exe': '360 Browser',
	'qqbrowser.exe': 'QQ Browser',
};

const CODING_TERMINAL_PROCESSES = new Set([
	'code.exe',
	'code - insiders.exe',
	'cursor.exe',
	'windsurf.exe',
	'zed.exe',
	'antigravity.exe',
	'devenv.exe',
	'idea64.exe',
	'pycharm64.exe',
	'webstorm64.exe',
	'goland64.exe',
	'clion64.exe',
	'rider64.exe',
	'rustrover64.exe',
	'windowsterminal.exe',
	'wt.exe',
	'powershell.exe',
	'pwsh.exe',
	'cmd.exe',
	'conemu64.exe',
	'mintty.exe',
	'wezterm-gui.exe',
	'alacritty.exe',
	'kitty.exe',
	'tabby.exe',
	'hyper.exe',
	'claude.exe',
	'codex.exe',
	'orca.exe',
	'sublime_text.exe',
	'nvim-qt.exe',
	'gvim.exe',
]);

const AGENT_CHAT_PROCESSES = new Set([
	'feishu.exe',
	'lark.exe',
	'telegram.exe',
	'chatgpt.exe',
	'doubao.exe',
	'kimi.exe',
	'yuanbao.exe',
	'cherry studio.exe',
	'chatbox.exe',
]);

const CHAT_SOCIAL_PROCESSES = new Set([
	'wechat.exe',
	'weixin.exe',
	'qq.exe',
	'tim.exe',
	'dingtalk.exe',
	'wxwork.exe',
	'slack.exe',
	'discord.exe',
	'whatsapp.exe',
	'ms-teams.exe',
	'teams.exe',
]);

const NOTE_WRITING_PROCESSES = new Set([
	'obsidian.exe',
	'notion.exe',
	'typora.exe',
	'logseq.exe',
	'winword.exe',
	'wps.exe',
	'outlook.exe',
	'olk.exe',
	'onenote.exe',
	'notepad.exe',
	'notepad++.exe',
	'yuque.exe',
	'siyuan.exe',
	'craft.exe',
	'thunderbird.exe',
]);

const BROWSER_PROCESSES = new Set([
	'chrome.exe',
	'msedge.exe',
	'firefox.exe',
	'brave.exe',
	'arc.exe',
	'vivaldi.exe',
	'opera.exe',
	'360chrome.exe',
	'qqbrowser.exe',
]);

const BROWSER_CODING_TITLE_RE = /\b(?:github\.dev|vscode\.dev|codespaces)\b/i;
const BROWSER_AGENT_TITLE_RE =
	/(?:\b(?:chatgpt|claude|gemini|deepseek|perplexity|poe|kimi|openwebui)\b|豆包|元宝|通义千问)/i;
const BROWSER_NOTE_TITLE_RE =
	/(?:\b(?:notion|google docs|gmail|outlook)\b|飞书云文档|腾讯文档|语雀|石墨文档)/i;
const BROWSER_SOCIAL_TITLE_RE =
	/(?:\b(?:discord|slack|whatsapp|telegram web)\b|微信网页版)/i;

export const DEFAULT_TIER_TRANSFORMATION_IDS: Partial<
	Record<AppContextTier, string>
> = {
	coding_terminal: 'ds-dev-ai',
	agent_chat: 'ds-dev-ai',
	chat_social: 'ds-default-chat',
	note_writing: 'ds-writing',
};

export function resolveFriendlyAppName(
	processName: string | null | undefined,
): string | null {
	const raw = processName?.trim();
	if (!raw) return null;
	const lower = raw.toLowerCase();
	if (FRIENDLY_APP_NAMES[lower]) return FRIENDLY_APP_NAMES[lower];
	const stem = raw.replace(/\.exe$/i, '').trim();
	return stem || null;
}

export function classifyWindowsApp(
	processName: string | null | undefined,
	windowTitle: string | null | undefined,
	isSelfWindow = false,
): { appTier: AppContextTier; activeApp: string | null } {
	if (isSelfWindow) {
		return { appTier: 'unknown', activeApp: null };
	}

	const lower = processName?.trim().toLowerCase() ?? '';
	const activeApp = resolveFriendlyAppName(processName);
	if (!lower) {
		return { appTier: 'unknown', activeApp: null };
	}

	if (CODING_TERMINAL_PROCESSES.has(lower)) {
		return { appTier: 'coding_terminal', activeApp };
	}
	if (AGENT_CHAT_PROCESSES.has(lower)) {
		return { appTier: 'agent_chat', activeApp };
	}
	if (CHAT_SOCIAL_PROCESSES.has(lower)) {
		return { appTier: 'chat_social', activeApp };
	}
	if (NOTE_WRITING_PROCESSES.has(lower)) {
		return { appTier: 'note_writing', activeApp };
	}
	if (BROWSER_PROCESSES.has(lower)) {
		const title = windowTitle?.trim() ?? '';
		if (title) {
			if (BROWSER_CODING_TITLE_RE.test(title)) {
				return { appTier: 'coding_terminal', activeApp };
			}
			if (BROWSER_AGENT_TITLE_RE.test(title)) {
				return { appTier: 'agent_chat', activeApp };
			}
			if (BROWSER_NOTE_TITLE_RE.test(title)) {
				return { appTier: 'note_writing', activeApp };
			}
			if (BROWSER_SOCIAL_TITLE_RE.test(title)) {
				return { appTier: 'chat_social', activeApp };
			}
		}
		return { appTier: 'browser_general', activeApp };
	}

	return { appTier: 'unknown', activeApp };
}
