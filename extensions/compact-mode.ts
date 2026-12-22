/**
 * compact-mode：把工具调用与思考压成紧凑的会话记录，不再刷屏。
 *
 * 每次请求期间，思考行与工具调用行按发生顺序写进同一个“活动块”：
 *   ○ thinking  我现在需要检查一下扩展文件…
 *   ✓ read      src/foo.ts  offset=1 limit=50
 *   ✓ bash      $ npm test
 *   ✓ thinking  检查完了，可以开始改代码…
 *
 * 布局：
 *   - 活动块前有一个空行（与用户输入隔开），块内各行之间没有空行；
 *   - 模型开始输出正文时结束活动块（正文前有一个空行）。
 *
 * 思考行（标签显示为 thinking）：
 *   - 每段从头开始流式打印；铺满行宽后以 … 结尾并冻结，不再刷新。
 *   - 思考内容换行开始新的一段时，同一行清空并从新段开头重新打印，
 *     所以长思考也能不断看到反馈。
 *   - 转录里的 Thinking 块完全隐藏（包括折叠后的 Thinking 标签）。
 *
 * 工具行：
 *   模型开始流式生成工具调用时就先显示 ○ 调用中（黄），工具执行结束后改为
 *   ✓ 成功（绿）/ ✗ 失败（红）；参数随流式生成更新，超宽自动截断为 …。
 *
 * Skill 调用行：
 *   ✓ skill  second-opinion  location=~/.pi/agent/skills/second-opinion/SKILL.md
 *   同样单行显示；展开（Ctrl+O）或关闭紧凑模式时恢复原生 [skill] 盒子渲染。
 *
 * 展开状态（Ctrl+O / app.tools.expand）：
 *   - 恢复 Pi 内置 / 其他扩展的完整工具渲染，活动块里只保留思考行。
 *
 * 命令：
 *   /compact-mode              切换开关
 *   /compact-mode on|off       打开 / 关闭紧凑模式
 *   /compact-mode recent N     只显示最近 N 条活动记录（off 显示全部）
 *   /compact-mode status       查看当前状态
 *   /compact-mode help         显示各子命令用法
 */

import {
	AssistantMessageComponent,
	SkillInvocationMessageComponent,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	MouseRegion,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	type Component,
} from "@earendil-works/pi-tui";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const FALLBACK_PREVIEW_LINES = 10;
const TOOL_NAME_COLUMN = 6;
const MAX_ARG_CHARS = 1000;
const ACTIVITY_ENTRY_TYPE = "compact-activity";
/** 旧版本用过的条目类型，保留渲染以兼容历史会话。 */
const LEGACY_ACTIVITY_ENTRY_TYPE = "quiet-tools-activity";
const THINKING_TEXT_LIMIT = 4000;

const PATH_KEYS = ["path", "file_path"];
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** 是否启用紧凑模式。默认开启；/compact-mode off 仅作用于当前进程。 */
let compactEnabled = true;

/**
 * 跨扩展 reload 共享的状态：/reload 会重新执行本模块，但 pi 的
 * AssistantMessageComponent 原型补丁仍引用旧闭包，因此开关状态放在 globalThis 上。
 */
const SHARED_STATE_KEY = Symbol.for("compact-mode.shared-state");
const sharedState: {
	compactEnabled: boolean;
	assistantPatched: boolean;
	skillPatched: boolean;
	theme?: Theme;
	/** 只显示最近 N 条活动记录；undefined 表示显示全部。 */
	recentLimit?: number;
	/** 当前会话中应当显示的记录行对象集合。 */
	visibleLineSet: WeakSet<object>;
	/** 会话状态刷新前先按“全部显示”兜底，避免加载瞬间误隐藏记录。 */
	windowReady: boolean;
} = ((globalThis as any)[SHARED_STATE_KEY] ??= {});

function expandHome(input: string): string {
	if (input === "~") return homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) {
		return resolve(homedir(), input.slice(2));
	}
	return input;
}

function compactModeConfigPath(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = envDir ? expandHome(envDir) : resolve(homedir(), ".pi", "agent");
	return resolve(agentDir, "compact-mode.json");
}

function loadRecentLimit(): number | undefined {
	try {
		const raw = readFileSync(compactModeConfigPath(), "utf8");
		const parsed = JSON.parse(raw);
		const value = parsed?.recentLimit;
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
			return value;
		}
	} catch {
		// 配置文件不存在或内容无法解析时回到默认值：显示全部。
	}
	return undefined;
}

/** 保存最近记录数量设置；返回错误信息（成功时为 undefined）。 */
function saveRecentLimit(limit: number | undefined): string | undefined {
	let tempPath: string | undefined;
	try {
		const path = compactModeConfigPath();
		mkdirSync(dirname(path), { recursive: true });
		tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(
			tempPath,
			JSON.stringify({ recentLimit: limit ?? null }, null, 2) + "\n",
			"utf8",
		);
		renameSync(tempPath, path);
		tempPath = undefined;
		return undefined;
	} catch (error) {
		if (tempPath) {
			try {
				unlinkSync(tempPath);
			} catch {
				// 清理临时文件失败时保留原始错误。
			}
		}
		return error instanceof Error ? error.message : String(error);
	}
}

sharedState.compactEnabled = true;
sharedState.assistantPatched ??= false;
sharedState.skillPatched ??= false;
sharedState.recentLimit = loadRecentLimit();
sharedState.visibleLineSet = new WeakSet();
sharedState.windowReady = false;

function hasRecentLimit(): boolean {
	return typeof sharedState.recentLimit === "number" && sharedState.recentLimit > 0;
}

function isLineVisible(line: object): boolean {
	if (!hasRecentLimit()) return true;
	if (!sharedState.windowReady) return true;
	return sharedState.visibleLineSet.has(line);
}

// =========================================================================
// 工具调用的单行格式化（带颜色版 + 纯文本版）
// =========================================================================

function singleLineText(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "   ")
		.replace(/\n/g, "\\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (ch) => {
			const code = ch.charCodeAt(0).toString(16).padStart(2, "0");
			return `\\x${code}`;
		});
}

function clipString(value: string): string {
	return value.length > MAX_ARG_CHARS ? value.slice(0, MAX_ARG_CHARS) : value;
}

function formatArgValue(value: any): string {
	if (typeof value === "string") return JSON.stringify(clipString(value));
	if (typeof value === "number" || typeof value === "boolean" || value === null) {
		return String(value);
	}
	if (value === undefined) return "undefined";
	try {
		const json = JSON.stringify(value, (_key, v) =>
			typeof v === "string" ? clipString(v) : v,
		);
		if (json === undefined) return String(value);
		return json.length > MAX_ARG_CHARS ? json.slice(0, MAX_ARG_CHARS) + "…" : json;
	} catch {
		return clipString(String(value));
	}
}

/** 路径显示：优先相对 cwd，其次 ~ 开头，否则保留原样。 */
function displayPath(rawPath: string, cwd: string | undefined): string {
	try {
		const base = cwd ?? process.cwd();
		const absolute = resolve(base, rawPath);
		const rel = relative(base, absolute);
		if (rel === "") return ".";
		if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return rel;
		const home = homedir();
		const relHome = relative(home, absolute);
		if (relHome === "") return "~";
		if (relHome !== ".." && !relHome.startsWith(".." + sep) && !isAbsolute(relHome)) {
			return "~" + sep + relHome;
		}
		return rawPath;
	} catch {
		return rawPath;
	}
}

interface ToolCallParts {
	toolName: string;
	pad: string;
	primary?:
		| { kind: "path"; text: string }
		| { kind: "command"; prompt: string; text: string };
	args: [string, string][];
}

function buildToolCallParts(rawToolName: string, args: any, cwd: string | undefined): ToolCallParts {
	const toolName = singleLineText(rawToolName);
	const pad = " ".repeat(Math.max(1, TOOL_NAME_COLUMN - visibleWidth(toolName) + 1));
	let primary: ToolCallParts["primary"];
	const rest: [string, any][] = [];

	if (args != null && typeof args === "object" && !Array.isArray(args)) {
		const entries = Object.entries(args) as [string, any][];
		const commandEntry = SHELL_TOOLS.has(toolName)
			? entries.find(([key]) => key === "command")
			: undefined;
		const pathEntry = entries.find(
			([key, value]) => PATH_KEYS.includes(key) && typeof value === "string" && value,
		);

		if (commandEntry && typeof commandEntry[1] === "string") {
			primary = {
				kind: "command",
				prompt: toolName === "powershell" ? "PS> " : "$ ",
				text: singleLineText(clipString(commandEntry[1])),
			};
			for (const [key, value] of entries) {
				if (key !== "command") rest.push([key, value]);
			}
		} else if (pathEntry) {
			primary = {
				kind: "path",
				text: singleLineText(displayPath(pathEntry[1] as string, cwd)),
			};
			for (const [key, value] of entries) {
				if (key !== pathEntry[0]) rest.push([key, value]);
			}
		} else {
			rest.push(...entries);
		}
	} else if (args !== undefined) {
		rest.push(["args", args]);
	}

	return {
		toolName,
		pad,
		primary,
		args: rest.map(([key, value]) => [singleLineText(key), formatArgValue(value)]),
	};
}

function renderToolCallStyled(parts: ToolCallParts, theme: Theme): string {
	let text = theme.fg("toolTitle", theme.bold(parts.toolName)) + parts.pad;
	if (parts.primary) {
		if (parts.primary.kind === "path") {
			text += theme.fg("accent", parts.primary.text);
		} else {
			text += theme.fg("muted", parts.primary.prompt) + theme.fg("toolTitle", parts.primary.text);
		}
	}
	if (parts.args.length > 0) {
		const pairs = parts.args
			.map(([key, value]) => `${theme.fg("dim", `${key}=`)}${theme.fg("muted", value)}`)
			.join(" ");
		text += (parts.primary ? "  " : "") + pairs;
	}
	return text;
}

function renderToolCallPlain(parts: ToolCallParts): string {
	let text = parts.toolName + parts.pad;
	if (parts.primary) {
		text += parts.primary.kind === "path"
			? parts.primary.text
			: parts.primary.prompt + parts.primary.text;
	}
	if (parts.args.length > 0) {
		const pairs = parts.args.map(([key, value]) => `${key}=${value}`).join(" ");
		text += (parts.primary ? "  " : "") + pairs;
	}
	return text;
}

type ToolStatus = "running" | "success" | "error";

function toolStatusSymbol(status: ToolStatus, theme: Theme): string {
	if (status === "error") return theme.fg("error", "✗");
	if (status === "success") return theme.fg("success", "✓");
	return theme.fg("warning", "○");
}

// =========================================================================
// 活动块数据与渲染
// =========================================================================

interface LiveThinkingLine {
	kind: "thinking";
	phase: "thinking" | "done";
	text: string;
	/** 行满后冻结的正文（尾部带 …），之后不再变化。 */
	frozen?: string;
}

interface LiveToolLine {
	kind: "tool";
	toolCallId: string;
	toolName: string;
	parts: ToolCallParts;
	status: ToolStatus;
	/** 是否已收到 tool_execution_start（仅流式阶段创建的行仍为 false）。 */
	started: boolean;
}

type LiveLine = LiveThinkingLine | LiveToolLine;

interface SnapshotLine {
	kind: "thinking" | "tool";
	symbolKind: "success" | "error" | "running";
	/** 符号后的完整纯文本（思考行是 “thinking  …”，工具行是 “read   path  args…”）。 */
	text: string;
}

interface ActivityBlockData {
	__live?: true;
	__history?: true;
	liveLines?: LiveLine[];
	snapshot?: SnapshotLine[];
}

const liveBlockSet = new WeakSet<object>();
const suppressedHistorySet = new WeakSet<object>();

let liveBlockData: ActivityBlockData | undefined;
/** liveBlockData 对应的条目是否已经 append 到会话（关闭紧凑模式期间创建的块暂不附加）。 */
let liveBlockAttached = false;
/** 关闭紧凑模式期间结束的块，等重新开启时再追加展示。 */
let pendingHistoryBlocks: ActivityBlockData[] = [];
let currentThinkingLine: LiveThinkingLine | undefined;
let assistantThinkingStreamed = false;
const toolLineById = new Map<string, LiveToolLine>();

/** 从头取不超过 maxWidth 列的内容（按字素宽度）。 */
function prefixToWidth(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	// truncateToWidth 处理动画/宽字符字素，并会附加 ANSI reset；这里是纯文本前缀，去掉末尾 reset。
	return truncateToWidth(text, maxWidth, "").replace(/\x1b\[0m$/, "");
}

class ActivityBlockComponent implements Component {
	private data: ActivityBlockData;
	private theme: Theme;
	private expanded: boolean;

	constructor(data: ActivityBlockData, theme: Theme, expanded: boolean) {
		this.data = data;
		this.theme = theme;
		this.expanded = expanded;
	}

	private lineAllowed(line: { kind: "thinking" | "tool" }): boolean {
		if (line.kind === "tool" && this.expanded) return false;
		if (!this.expanded && hasRecentLimit() && !isLineVisible(line)) return false;
		return true;
	}

	/** 供宿主条目前面的空行判断是否仍需占位（整块被窗口隐藏时不留空白行）。 */
	compactHasVisibleContent(): boolean {
		const lines = this.data.__history
			? (this.data.snapshot ?? [])
			: (this.data.liveLines ?? []);
		for (const line of lines) {
			if (this.lineAllowed(line)) return true;
		}
		return false;
	}

	private foldedCount(lines: Array<{ kind: "thinking" | "tool" }>): number {
		if (this.expanded || !hasRecentLimit()) return 0;
		let count = 0;
		for (const line of lines) {
			if (!isLineVisible(line)) count++;
		}
		return count;
	}

	private pushFoldedNotice(lines: string[], count: number, maxWidth: number): void {
		const notice = this.theme.fg("muted", `… (+${count})`);
		lines.push(truncateToWidth(` ${notice}`, maxWidth, "…", true));
	}

	invalidate(): void {}

	render(width: number): string[] {
		const maxWidth = Math.max(1, width);
		const lines: string[] = [];

		if (this.data.__history) {
			const snapshot = this.data.snapshot ?? [];
			const folded = this.foldedCount(snapshot);
			let noticePushed = false;
			for (const line of snapshot) {
				if (!this.lineAllowed(line)) continue;
				if (!noticePushed && folded > 0) {
					this.pushFoldedNotice(lines, folded, maxWidth);
					noticePushed = true;
				}
				const symbol = line.symbolKind === "error"
					? this.theme.fg("error", "✗")
					: line.symbolKind === "running"
						? this.theme.fg("warning", "○")
						: this.theme.fg("success", "✓");
				let rawText = line.text;
				// 兼容旧版历史快照里写的是中文标签 “思考”。
				if (line.kind === "thinking" && rawText.startsWith("思考")) {
					rawText = "thinking" + rawText.slice(2);
				}
				const text = line.kind === "thinking"
					? this.theme.italic(this.theme.fg("thinkingText", rawText))
					: this.theme.fg("toolOutput", rawText);
				lines.push(truncateToWidth(` ${symbol} ${text}`, maxWidth, "…", true));
			}
			return lines;
		}

		const liveLines = this.data.liveLines ?? [];
		const folded = this.foldedCount(liveLines);
		let noticePushed = false;
		for (const line of liveLines) {
			if (!this.lineAllowed(line)) continue;
			if (!noticePushed && folded > 0) {
				this.pushFoldedNotice(lines, folded, maxWidth);
				noticePushed = true;
			}
			if (line.kind === "thinking") {
				lines.push(this.renderThinkingLine(line, maxWidth));
			} else {
				const styled = renderToolCallStyled(line.parts, this.theme);
				const symbol = toolStatusSymbol(line.status, this.theme);
				lines.push(truncateToWidth(` ${symbol} ${styled}`, maxWidth, "…", true));
			}
		}
		return lines;
	}

	private renderThinkingLine(line: LiveThinkingLine, maxWidth: number): string {
		const status = line.phase === "done"
			? this.theme.fg("success", "✓")
			: this.theme.fg("warning", "○");
		const prefix = ` ${status} ${this.theme.fg("muted", "thinking")}`;

		let body = line.frozen;
		if (body === undefined) {
			const normalized = line.text.replace(/\s+/g, " ").trim();
			if (!normalized) {
				return truncateToWidth(prefix, maxWidth, "…", true);
			}
			const gap = "  ";
			const avail = Math.max(1, maxWidth - visibleWidth(prefix + gap));
			if (visibleWidth(normalized) <= avail) {
				body = normalized;
			} else {
				body = prefixToWidth(normalized, Math.max(0, avail - 1)) + "…";
				// 行满后冻结，后续 delta 不再改变这一行的显示。
				line.frozen = body;
			}
		}

		const text = body
			? prefix + "  " + this.theme.italic(this.theme.fg("thinkingText", body))
			: prefix;
		return truncateToWidth(text, maxWidth, "…", true);
	}
}

/**
 * 宿主的 CustomEntryComponent 会在每个 custom entry 前加一个 Spacer(1)。
 * 活动行被最近 N 条窗口过滤后，整条记录可能没有可见内容；把它的
 * Spacer 换成按需渲染的空行，整块隐藏时不要留下多余的空白行。
 */
const BLANK_LINE: string[] = [""];
const NO_LINES: string[] = [];

/**
 * 紧凑模式关闭时仍给宿主返回一个零高度组件，让 CustomEntryComponent 保留在
 * chatContainer 中；之后重新开启时才能通过 setToolsExpanded 重建并恢复显示。
 */
class HiddenEntryComponent implements Component {
	invalidate(): void {}

	render(_width: number): string[] {
		return NO_LINES;
	}

	compactHasVisibleContent(): boolean {
		return false;
	}
}

class ConditionalSpacer implements Component {
	private readonly target: { compactHasVisibleContent(): boolean };

	constructor(target: { compactHasVisibleContent(): boolean }) {
		this.target = target;
	}

	invalidate(): void {}

	render(_width: number): string[] {
		return this.target.compactHasVisibleContent() ? BLANK_LINE : NO_LINES;
	}
}

function patchContainerAddChild(): void {
	const proto = Container.prototype as any;
	if (proto.__compactModeAddChildPatched) return;
	proto.__compactModeAddChildPatched = true;
	const originalAddChild = proto.addChild;
	proto.addChild = function (this: any, component: any) {
		// 只处理 CustomEntryComponent.rebuild 内部紧跟 Spacer(1) 添加的活动组件，
		// 避免影响其他容器/扩展的普通 addChild 调用。
		if (
			component &&
			typeof component.compactHasVisibleContent === "function" &&
			this &&
			this.customComponent === component &&
			"entry" in this &&
			"renderer" in this
		) {
			const children = this.children;
			if (Array.isArray(children) && children.length > 0) {
				const last = children[children.length - 1];
				if (last instanceof Spacer) {
					children[children.length - 1] = new ConditionalSpacer(component);
				}
			}
		}
		return originalAddChild.call(this, component);
	};
}

/** 重新计算当前分支最后 N 条可见活动行；只隐藏显示，不改会话数据。 */
function refreshWindow(ctx: ExtensionContext): void {
	const visible = new WeakSet<object>();
	if (hasRecentLimit()) {
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		let remaining = sharedState.recentLimit!;
		// 从当前分支末尾向前扫描，取够 N 行就停止，避免长会话每新增一行都遍历全部分支。
		for (let i = branch.length - 1; i >= 0 && remaining > 0; i--) {
			const entry = branch[i] as any;
			if (!entry || entry.type !== "custom") continue;
			if (
				entry.customType !== ACTIVITY_ENTRY_TYPE &&
				entry.customType !== LEGACY_ACTIVITY_ENTRY_TYPE
			) {
				continue;
			}
			const data = entry.data as ActivityBlockData | undefined;
			if (!data) continue;
			let lines: object[] | undefined;
			if (liveBlockSet.has(data)) {
				lines = data.liveLines ?? [];
			} else if (suppressedHistorySet.has(data)) {
				// 当前进程里由 live 条目显示，历史快照只用于重载恢复。
				continue;
			} else if (data.__history && Array.isArray(data.snapshot)) {
				lines = data.snapshot;
			} else {
				continue;
			}
			for (let j = lines.length - 1; j >= 0 && remaining > 0; j--) {
				visible.add(lines[j]);
				remaining--;
			}
			if (remaining <= 0) break;
		}
	}
	sharedState.visibleLineSet = visible;
	sharedState.windowReady = true;
}

function ensureLiveBlock(pi: ExtensionAPI): ActivityBlockData {
	if (liveBlockData) return liveBlockData;
	const data: ActivityBlockData = { __live: true, liveLines: [] };
	liveBlockSet.add(data);
	liveBlockData = data;
	liveBlockAttached = false;
	if (compactEnabled) {
		// 追加到会话流里（进入聊天记录、随内容滚动），不进入 LLM 上下文。
		pi.appendEntry(ACTIVITY_ENTRY_TYPE, data);
		liveBlockAttached = true;
	}
	return data;
}

function finishThinkingLine(): void {
	if (currentThinkingLine) {
		if (currentThinkingLine.phase === "thinking") {
			currentThinkingLine.phase = "done";
		}
		currentThinkingLine = undefined;
	}
}

/**
 * 追加思考 delta。遇到换行（新的一段）时清空当前行并重新从新段开头打印；
 * 即使上一段已冻结（行满）也要继续扫描换行，否则长思考会一直没反馈。
 */
function appendThinkingDelta(line: LiveThinkingLine, rawDelta: string): void {
	const delta = rawDelta.replace(/\r/g, "");
	let rest = delta;
	while (rest.length > 0) {
		const nlIndex = rest.indexOf("\n");
		if (nlIndex === -1) {
			if (line.frozen === undefined) {
				line.text += rest;
				if (line.text.length > THINKING_TEXT_LIMIT) {
					line.text = line.text.slice(0, THINKING_TEXT_LIMIT);
				}
			}
			break;
		}

		const before = rest.slice(0, nlIndex);
		if (line.frozen === undefined) {
			line.text += before;
		}
		// 新的一段：同一行清空，从新段开头重新打印。
		line.text = "";
		line.frozen = undefined;
		rest = rest.slice(nlIndex + 1);
	}
}

function finalizeActivityBlock(pi: ExtensionAPI): void {
	finishThinkingLine();
	if (!liveBlockData) return;

	const data = liveBlockData;
	liveBlockData = undefined;
	liveBlockAttached = false;

	const snapshot: SnapshotLine[] = [];
	for (const line of data.liveLines ?? []) {
		if (line.kind === "thinking") {
			const normalized = line.text.replace(/\s+/g, " ").trim();
			snapshot.push({
				kind: "thinking",
				symbolKind: "success",
				text: normalized ? `thinking  ${normalized}` : "thinking",
			});
		} else {
			snapshot.push({
				kind: "tool",
				symbolKind: line.status === "error"
					? "error"
					: line.status === "success"
						? "success"
						: "running",
				text: renderToolCallPlain(line.parts),
			});
		}
	}
	toolLineById.clear();

	if (snapshot.length === 0) return;
	const historyData: ActivityBlockData = { __history: true, snapshot };
	if (compactEnabled) {
		// 另存一条历史条目；会话重载/恢复后由它显示同样的紧凑记录。
		suppressedHistorySet.add(historyData);
		pi.appendEntry(ACTIVITY_ENTRY_TYPE, historyData);
	} else {
		// 关闭紧凑模式期间：旧 live 条目不应再作为 live 重新显示，快照等重新开启时再追加。
		liveBlockSet.delete(data);
		pendingHistoryBlocks.push(historyData);
	}
}

function retireLiveBlock(): void {
	if (liveBlockData) {
		liveBlockSet.delete(liveBlockData);
	}
	liveBlockData = undefined;
	liveBlockAttached = false;
	currentThinkingLine = undefined;
	toolLineById.clear();
}

function resetActivityState(): void {
	retireLiveBlock();
	pendingHistoryBlocks = [];
}

/** 重新开启紧凑模式时，补上关闭期间积攒的活动块。 */
function flushPendingBlocks(pi: ExtensionAPI): void {
	for (const historyData of pendingHistoryBlocks) {
		pi.appendEntry(ACTIVITY_ENTRY_TYPE, historyData);
	}
	pendingHistoryBlocks = [];
	if (liveBlockData && !liveBlockAttached) {
		pi.appendEntry(ACTIVITY_ENTRY_TYPE, liveBlockData);
		liveBlockAttached = true;
	}
}

function toolCallBlockAt(message: any, contentIndex: number | undefined): any {
	if (typeof contentIndex !== "number") return undefined;
	const content = Array.isArray(message?.content) ? message.content : [];
	const block = content[contentIndex];
	return block && block.type === "toolCall" ? block : undefined;
}

/**
 * 流式生成工具调用阶段就创建/更新工具行，让用户立刻看到“调用中”状态。
 * 若本消息已经输出可见正文，活动块已经结束；此时不新建块（否则会被宿主插到
 * 正文前面），留给 tool_execution_start 在正文之后创建并接管。
 */
function upsertStreamingToolLine(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	partial: any,
	contentIndex: number | undefined,
	finalToolCall?: any,
): void {
	const block = finalToolCall ?? toolCallBlockAt(partial, contentIndex);
	if (!block) return;
	const toolCallId = typeof block.id === "string" ? block.id : "";
	const toolName = typeof block.name === "string" ? block.name : "";
	if (!toolCallId || !toolName) return;

	const parts = buildToolCallParts(toolName, block.arguments, ctx.cwd);
	const existing = toolLineById.get(toolCallId);
	if (existing) {
		existing.toolName = toolName;
		existing.parts = parts;
		existing.status = "running";
		return;
	}
	if (!liveBlockData && messageHasVisibleText(partial)) return;

	const line: LiveToolLine = {
		kind: "tool",
		toolCallId,
		toolName,
		parts,
		status: "running",
		started: false,
	};
	toolLineById.set(toolCallId, line);
	ensureLiveBlock(pi).liveLines!.push(line);
	refreshWindow(ctx);
}

/**
 * 正文开始时若活动块里还有仅处于流式阶段的工具行，把它们从当前块摘除。
 * 否则 finalize 会先写一条 running 快照并清空 toolLineById，随后执行事件会
 * 再新建一行，造成重复行和永不结束的 ○。摘除后由 tool_execution_start
 * 在正文之后新建活动块展示该工具行。
 */
function discardPendingStreamingToolLines(): boolean {
	if (!liveBlockData || toolLineById.size === 0) return false;
	const pendingIds = new Set<string>();
	for (const [id, line] of toolLineById) {
		if (!line.started) pendingIds.add(id);
	}
	if (pendingIds.size === 0) return false;
	liveBlockData.liveLines = (liveBlockData.liveLines ?? []).filter(
		(line) => !(line.kind === "tool" && pendingIds.has(line.toolCallId)),
	);
	for (const id of pendingIds) toolLineById.delete(id);
	return true;
}

/** 流中止/报错或运行结束时尚未收到 execution_end 的工具行：标为失败，避免历史里永久停在 ○。 */
function failPendingToolLines(): void {
	for (const [id, line] of [...toolLineById]) {
		line.status = "error";
		toolLineById.delete(id);
	}
}

/** 从最终 assistant 消息里提取 thinking 文本（用于非流式 provider 的兜底）。 */
function extractThinkingText(message: any): string {
	const content = Array.isArray(message?.content) ? message.content : [];
	return content
		.filter((b: any) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim())
		.map((b: any) => b.thinking)
		.join("\n\n");
}

function messageHasVisibleText(message: any): boolean {
	const content = Array.isArray(message?.content) ? message.content : [];
	return content.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.trim());
}

/**
 * 当 hideThinkingBlock=false（pi 默认）时，AssistantMessageComponent 会把
 * thinking 块按可见内容加入，即使 markdown transformer 返回空串也会留下 Spacer。
 * pi 1.10.0 没有暴露设置项，因此临时把组件内部状态切到“隐藏 + 空标签”再调用原方法。
 */
function patchAssistantMessageComponent(): void {
	if (sharedState.assistantPatched) return;
	const proto = AssistantMessageComponent.prototype as any;
	const original = proto.updateContent;
	if (typeof original !== "function") {
		sharedState.assistantPatched = true;
		return;
	}
	const wrapped = function (this: any, message: any, isStreaming?: boolean) {
		if (!sharedState.compactEnabled || this.hideThinkingBlock === true || !("hideThinkingBlock" in this)) {
			return original.call(this, message, isStreaming);
		}
		const hadHide = this.hideThinkingBlock;
		const hadLabel = this.hiddenThinkingLabel;
		this.hideThinkingBlock = true;
		this.hiddenThinkingLabel = "";
		try {
			return original.call(this, message, isStreaming);
		} finally {
			this.hideThinkingBlock = hadHide;
			this.hiddenThinkingLabel = hadLabel;
		}
	};
	(proto as any).__compactModeOriginalUpdateContent = original;
	proto.updateContent = wrapped;
	sharedState.assistantPatched = true;
}

class CompactSkillLine implements Component {
	private text: string;

	constructor(text: string) {
		this.text = text;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return [truncateToWidth(this.text, Math.max(1, width), "…", true)];
	}
}

/**
 * 将 `/skill:name` 调用时的 [skill] 盒子压成一行，与工具/思考紧凑行一致。
 * 展开（Ctrl+O）或关闭紧凑模式时恢复原生 SkillInvocationMessageComponent 渲染。
 */
function patchSkillInvocationComponent(): void {
	if (sharedState.skillPatched) return;
	const proto = SkillInvocationMessageComponent.prototype as any;
	const original = proto.updateDisplay;
	if (typeof original !== "function") {
		sharedState.skillPatched = true;
		return;
	}
	const wrapped = function (this: any) {
		const hasOriginal = "__compactOrigPaddingY" in this;
		if (!sharedState.compactEnabled || this.expanded || !sharedState.theme) {
			if (hasOriginal) {
				this.paddingY = this.__compactOrigPaddingY;
				this.bgFn = this.__compactOrigBgFn;
			}
			return original.call(this);
		}
		if (!hasOriginal) {
			this.__compactOrigPaddingY = this.paddingY;
			this.__compactOrigBgFn = this.bgFn;
		}
		this.paddingY = 0;
		this.bgFn = undefined;
		this.clear();

		const theme = sharedState.theme;
		const skillBlock = this.skillBlock ?? {};
		const name = singleLineText(String(skillBlock.name ?? "skill"));
		const locationRaw = typeof skillBlock.location === "string" ? skillBlock.location : "";
		const location = locationRaw ? singleLineText(displayPath(locationRaw, undefined)) : "";
		const pad = " ".repeat(Math.max(1, TOOL_NAME_COLUMN - visibleWidth("skill") + 1));
		let line = `${theme.fg("success", "✓")} ${theme.fg("toolTitle", theme.bold("skill"))}${pad}${theme.fg("accent", name)}`;
		if (location) {
			line += `  ${theme.fg("dim", "location=")}${theme.fg("muted", location)}`;
		}
		const content = new CompactSkillLine(line);
		this.addChild(
			new MouseRegion(content, (event: any) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	};
	proto.updateDisplay = wrapped;
	sharedState.skillPatched = true;
}

// =========================================================================
// 展开状态 / 原始模式下的渲染（折叠时工具行由活动块接管）
// =========================================================================

class EmptyComponent implements Component {
	render(_width: number): string[] {
		return [];
	}
	invalidate(): void {}
}

/**
 * 展开状态或关闭紧凑模式时的行外壳。ToolExecutionComponent 在
 * renderShell: "self" 时不再套默认 Box，所以这里自己补上水平 padding 和背景色。
 */
class PaddedRow implements Component {
	private inner: Component;
	private theme: Theme;
	private bgName: "toolPendingBg" | "toolSuccessBg" | "toolErrorBg";
	private paddingX: number;

	constructor(inner: Component, theme: Theme, context: any) {
		this.inner = inner;
		this.theme = theme;
		this.bgName = context.isPartial
			? "toolPendingBg"
			: context.isError
				? "toolErrorBg"
				: "toolSuccessBg";
		this.paddingX = context.outputPad ?? 1;
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	render(width: number): string[] {
		const box = new Box(this.paddingX, 0, (text: string) => this.theme.bg(this.bgName, text));
		box.addChild(this.inner);
		return box.render(width);
	}
}

function unwrapLastComponent(last: Component | undefined): Component | undefined {
	if (!last) return undefined;
	// 折叠状态下我们返回的是占位 EmptyComponent，不是 stock renderer 自己的组件；
	// 必须当作 undefined 传入，否则内置 renderer 会对它调用 setText()/clear() 报错。
	if (last instanceof EmptyComponent) return undefined;
	return last instanceof PaddedRow ? (last as any).inner : last;
}

function fallbackValueText(value: any, pretty: boolean): string {
	if (typeof value === "string") return clipString(value);
	try {
		const json = JSON.stringify(
			value,
			(_k, v) => (typeof v === "string" ? clipString(v) : v),
			pretty ? 2 : undefined,
		);
		const text = json ?? String(value);
		return text.length > MAX_ARG_CHARS ? text.slice(0, MAX_ARG_CHARS) + "…" : text;
	} catch {
		return clipString(String(value));
	}
}

function fallbackCallComponent(
	toolName: string,
	args: any,
	theme: Theme,
	expanded: boolean,
): Component {
	const header = theme.fg("toolTitle", theme.bold(singleLineText(toolName)));
	if (args == null) return new Text(header, 0, 0);
	const entries: [string, any][] =
		typeof args === "object" && !Array.isArray(args)
			? (Object.entries(args) as [string, any][])
			: [["args", args]];
	if (entries.length === 0) return new Text(header, 0, 0);

	if (expanded) {
		const lines = entries.map(([key, value]) => {
			const text = fallbackValueText(value, true);
			return `  ${singleLineText(key)}: ${String(text).replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		return new Text(`${header}\n${theme.fg("muted", lines.join("\n"))}`, 0, 0);
	}

	const pairs = entries
		.map(([key, value]) => `${singleLineText(key)}=${formatArgValue(value)}`)
		.join(" ");
	const preview = pairs.length > 120 ? `${pairs.slice(0, 117)}...` : pairs;
	return new Text(`${header} ${theme.fg("muted", preview)}`, 0, 0);
}

function resultText(result: any): string {
	const content = Array.isArray(result?.content) ? result.content : [];
	return content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n");
}

function fallbackResultComponent(
	result: any,
	options: { expanded: boolean },
	theme: Theme,
	context: any,
): Component {
	const output = resultText(result);
	if (!output) return new EmptyComponent();
	const lines = output.split("\n");
	const displayLines = options.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	const remaining = lines.length - displayLines.length;
	let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

// =========================================================================
// 扩展入口
// =========================================================================

export default function (pi: ExtensionAPI) {
	patchAssistantMessageComponent();
	patchSkillInvocationComponent();
	patchContainerAddChild();

	// 折叠状态：工具行由活动块接管，这里返回空组件隐藏 ToolExecutionComponent。
	// 展开状态 / 关闭紧凑模式：委托内置或其他扩展的 renderer。
	pi.registerToolRenderer((toolName, next) => {
		const base = next();
		const baseIsSelfShell = base?.renderShell === "self";

		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const stock = base?.renderCall;
				const expanded = context.expanded;
				if (compactEnabled && !expanded) {
					return new EmptyComponent();
				}
				if (stock) {
					const innerCtx = { ...context, lastComponent: unwrapLastComponent(context.lastComponent) };
					const inner = stock(args, theme, innerCtx);
					return baseIsSelfShell ? inner : new PaddedRow(inner, theme, context);
				}
				const inner = fallbackCallComponent(toolName, args, theme, expanded);
				return new PaddedRow(inner, theme, context);
			},
			renderResult(result, options, theme, context) {
				const stock = base?.renderResult;
				const expanded = options.expanded;
				if (compactEnabled && !expanded) {
					return new EmptyComponent();
				}
				if (stock) {
					const innerCtx = { ...context, lastComponent: unwrapLastComponent(context.lastComponent) };
					const inner = stock(result, options, theme, innerCtx);
					return baseIsSelfShell ? inner : new PaddedRow(inner, theme, context);
				}
				const inner = fallbackResultComponent(result, options, theme, context);
				return new PaddedRow(inner, theme, context);
			},
		};
	});

	const renderActivityEntry = (
		entry: { data?: unknown },
		options: { expanded: boolean },
		theme: Theme,
	) => {
		const data = entry.data as ActivityBlockData | undefined;
		if (!data) return undefined;
		if (suppressedHistorySet.has(data)) return undefined;
		const isLive = liveBlockSet.has(data);
		const isHistory = data.__history && Array.isArray(data.snapshot);
		if (!isLive && !isHistory) return undefined;
		if (!compactEnabled) return new HiddenEntryComponent();
		return new ActivityBlockComponent(data, theme, options.expanded);
	};
	pi.registerEntryRenderer(ACTIVITY_ENTRY_TYPE, renderActivityEntry);
	pi.registerEntryRenderer(LEGACY_ACTIVITY_ENTRY_TYPE, renderActivityEntry);

	// 当 settings 里 hideThinkingBlock 为 false 时，兜底把思考 Markdown 清空。
	pi.registerMarkdownTransformer(
		(markdown, { messageType }) => {
			if (compactEnabled && messageType === "assistant-thinking") return "";
			return markdown;
		},
		{ messageTypes: ["assistant-thinking"] },
	);

	pi.on("session_start", (_event, ctx) => {
		resetActivityState();
		assistantThinkingStreamed = false;
		if (ctx.mode !== "tui") return;
		sharedState.theme = ctx.ui.theme;
		if (compactEnabled) {
			// 空标签 = 隐藏的 Thinking 块什么都不渲染（包括间距）。
			ctx.ui.setHiddenThinkingLabel("");
		}
		refreshWindow(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		resetActivityState();
		assistantThinkingStreamed = false;
		if (ctx.mode !== "tui") return;
		refreshWindow(ctx);
	});

	pi.on("before_agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		finalizeActivityBlock(pi);
		// 保留 pendingHistoryBlocks（关闭紧凑模式期间积攒的块等开启时补回）。
		retireLiveBlock();
		assistantThinkingStreamed = false;
	});

	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.message.role === "assistant") assistantThinkingStreamed = false;
	});

	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.message.role !== "assistant") return;
		const update = event.assistantMessageEvent;
		if (!update) return;

		if (update.type === "thinking_start") {
			assistantThinkingStreamed = true;
			finishThinkingLine();
			const line: LiveThinkingLine = { kind: "thinking", phase: "thinking", text: "" };
			currentThinkingLine = line;
			ensureLiveBlock(pi).liveLines!.push(line);
			refreshWindow(ctx);
		} else if (update.type === "thinking_delta") {
			assistantThinkingStreamed = true;
			if (!currentThinkingLine || currentThinkingLine.phase !== "thinking") {
				const line: LiveThinkingLine = { kind: "thinking", phase: "thinking", text: "" };
				currentThinkingLine = line;
				ensureLiveBlock(pi).liveLines!.push(line);
				refreshWindow(ctx);
			}
			appendThinkingDelta(currentThinkingLine, update.delta);
		} else if (update.type === "thinking_end") {
			finishThinkingLine();
		} else if (update.type === "text_start" || update.type === "text_delta") {
			// 模型开始输出正文：结束当前活动块，正文前留一个空行。
			finishThinkingLine();
			const discarded = discardPendingStreamingToolLines();
			finalizeActivityBlock(pi);
			if (discarded) refreshWindow(ctx);
		} else if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
			// 工具调用一开始就显示调用中状态，参数随流式片段更新。
			if (currentThinkingLine?.phase === "thinking") finishThinkingLine();
			upsertStreamingToolLine(pi, ctx, update.partial ?? event.message, update.contentIndex);
		} else if (update.type === "toolcall_end") {
			if (currentThinkingLine?.phase === "thinking") finishThinkingLine();
			upsertStreamingToolLine(
				pi,
				ctx,
				update.partial ?? event.message,
				update.contentIndex,
				update.toolCall,
			);
		} else if (update.type === "done" || update.type === "error") {
			// 兜底：有些 provider 不发送 thinking_end。
			if (currentThinkingLine?.phase === "thinking") finishThinkingLine();
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.message.role !== "assistant") return;

		// 非流式 provider 兜底：最终消息里才有完整 thinking 时补一条 done 行。
		const thinkingText = extractThinkingText(event.message);
		if (thinkingText) {
			const lines = liveBlockData?.liveLines ?? [];
			let lastThinking: LiveThinkingLine | undefined;
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = lines[i];
				if (line.kind === "thinking") {
					lastThinking = line;
					break;
				}
			}
			if (
				currentThinkingLine &&
				currentThinkingLine.phase === "thinking" &&
				!currentThinkingLine.text.trim() &&
				currentThinkingLine.frozen === undefined
			) {
				currentThinkingLine.text = thinkingText;
			} else if (lastThinking && !lastThinking.text.trim() && lastThinking.frozen === undefined) {
				lastThinking.text = thinkingText;
			} else if (!assistantThinkingStreamed) {
				const line: LiveThinkingLine = { kind: "thinking", phase: "done", text: thinkingText };
				ensureLiveBlock(pi).liveLines!.push(line);
			}
		}

		finishThinkingLine();
		assistantThinkingStreamed = false;
		if (event.message.stopReason === "aborted" || event.message.stopReason === "error") {
			// 流在工具执行前中止/报错：这些工具行不会再收到 execution_end，别留下永久 ○。
			failPendingToolLines();
		}
		if (messageHasVisibleText(event.message) && liveBlockData) {
			discardPendingStreamingToolLines();
			finalizeActivityBlock(pi);
		}
		refreshWindow(ctx);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.parentToolCallId) return; // codemode 等嵌套调用不重复显示
		finishThinkingLine();
		const parts = buildToolCallParts(event.toolName, event.args, ctx.cwd);
		const existing = toolLineById.get(event.toolCallId);
		if (existing) {
			// 流式生成阶段已经展示过这一行：用执行事件里的完整参数刷新，不重复添加。
			existing.toolName = event.toolName;
			existing.parts = parts;
			existing.status = "running";
			existing.started = true;
			return;
		}
		const line: LiveToolLine = {
			kind: "tool",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			parts,
			status: "running",
			started: true,
		};
		toolLineById.set(event.toolCallId, line);
		ensureLiveBlock(pi).liveLines!.push(line);
		refreshWindow(ctx);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const line = toolLineById.get(event.toolCallId);
		if (!line) return;
		line.status = event.isError ? "error" : "success";
		toolLineById.delete(event.toolCallId);
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		finishThinkingLine();
		assistantThinkingStreamed = false;
		// 兜底：运行结束时仍未收到 execution_end 的工具行不应继续显示为运行中。
		failPendingToolLines();
		finalizeActivityBlock(pi);
	});

	// =========================================================================
	// 命令：/compact-mode [on|off|recent N|status]
	// =========================================================================

	const setCompact = (enabled: boolean, ctx: ExtensionContext) => {
		compactEnabled = enabled;
		sharedState.compactEnabled = enabled;

		if (ctx.mode === "tui") {
			if (enabled) {
				// 先补上关闭期间积攒的活动块，再更新显示。
				flushPendingBlocks(pi);
				ctx.ui.setHiddenThinkingLabel("");
			} else {
				ctx.ui.setHiddenThinkingLabel(undefined);
			}
			refreshWindow(ctx);
		}

		// 翻转两次工具展开状态，让已经渲染过的工具行用新的开关重新渲染，
		// 同时恢复用户原来的展开/折叠选择。
		const wasExpanded = ctx.ui.getToolsExpanded();
		ctx.ui.setToolsExpanded(!wasExpanded);
		ctx.ui.setToolsExpanded(wasExpanded);
		ctx.ui.notify(
			enabled
				? "compact-mode：已开启，思考和工具调用按行写入会话（Ctrl+O 可展开工具详情）"
				: "compact-mode：已关闭，恢复 Pi 默认的工具与思考显示",
			"info",
		);
	};

	const setRecent = (limit: number | undefined, ctx: ExtensionContext) => {
		sharedState.recentLimit = limit;
		if (ctx.mode === "tui") {
			refreshWindow(ctx);
		}
		const saveError = saveRecentLimit(limit);
		const status = limit === undefined
			? "compact-mode：显示全部活动记录"
			: `compact-mode：只显示最近 ${limit} 条活动记录`;
		ctx.ui.notify(
			saveError ? `${status}（保存配置失败：${saveError}）` : status,
			saveError ? "warning" : "info",
		);
	};

	pi.registerCommand("compact-mode", {
		description: "把工具调用和思考压成紧凑的会话记录（/compact-mode help 查看用法）",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim();
			const [first = "", ...rest] = trimmed ? trimmed.split(/\s+/) : [];
			const action = first.toLowerCase();
			if (action === "help") {
				ctx.ui.notify(
					[
						"compact-mode 用法：",
						"/compact-mode                 切换紧凑模式开关",
						"/compact-mode on|off          打开 / 关闭紧凑模式",
						"/compact-mode recent <N>      只显示最近 N 条活动记录",
						"/compact-mode recent off      显示全部活动记录（也支持 0 / all / none）",
						"/compact-mode recent          查看当前最近记录设置",
						"/compact-mode status          查看当前状态",
						"/compact-mode help            显示本帮助",
					].join("\n"),
					"info",
				);
			} else if (action === "on") {
				setCompact(true, ctx);
			} else if (action === "off") {
				setCompact(false, ctx);
			} else if (action === "status") {
				const recent = hasRecentLimit()
					? `只显示最近 ${sharedState.recentLimit} 条活动记录`
					: "显示全部活动记录";
				ctx.ui.notify(
					`compact-mode：${compactEnabled ? "已开启" : "已关闭"}；${recent}`,
					"info",
				);
			} else if (action === "recent") {
				const value = (rest[0] ?? "").toLowerCase();
				if (!value || value === "status") {
					const current = hasRecentLimit()
						? `当前只显示最近 ${sharedState.recentLimit} 条活动记录`
						: "当前显示全部活动记录";
					ctx.ui.notify(
						`compact-mode：${current}。用法：/compact-mode recent <正整数|off>`,
						"info",
					);
					return;
				}
				if (value === "off" || value === "all" || value === "none" || value === "0") {
					setRecent(undefined, ctx);
					return;
				}
				if (!/^\d+$/.test(value)) {
					ctx.ui.notify(
						"compact-mode：条数必须是正整数，或用 off 显示全部",
						"error",
					);
					return;
				}
				const limit = Number(value);
				if (!Number.isSafeInteger(limit) || limit <= 0) {
					ctx.ui.notify(
						"compact-mode：条数必须是正整数，或用 off 显示全部",
						"error",
					);
					return;
				}
				setRecent(limit, ctx);
			} else {
				setCompact(!compactEnabled, ctx);
			}
		},
	});
}
