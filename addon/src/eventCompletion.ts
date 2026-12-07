import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { COMPLETION_MODE_SETTING, getCompletionMode, type CompletionMode } from './completionMode';
import { cached, linesOf, sourceOf } from './documentCache';
import { parseEventInfoParams } from './luaDoc';

/** 事件定义文件 */
const EVENT_DEFINITIONS_FILE_20 = path.join('declarations', '2.0', 'MNEvent.d.json');
const EVENT_DEFINITIONS_FILE_30 = path.join('declarations', '3.0', 'MNEvent.d.lua');

/** 3.0 模式支持的事件枚举类 */
const EVENT_CLASSES_30 = ['TriggerEvent', 'ObjectEvent'] as const;
type EventClass30 = typeof EVENT_CLASSES_30[number];

export type EventDefinition = {
    desc?: string;
    event_info?: Record<string, string>;
};

/** 事件补全的会话状态，集中管理避免散落的模块级变量 */
type CompletionState = {
    mode: CompletionMode;
    ready: boolean;
    definitions: Map<string, EventDefinition>;
    /** 2.0 模式的完整补全项缓存 */
    flatItems: vscode.CompletionItem[] | null;
    /** 3.0 模式按类名缓存的补全项 */
    classItems: Map<EventClass30, vscode.CompletionItem[]>;
};

const state: CompletionState = {
    mode: '2.0',
    ready: false,
    definitions: new Map(),
    flatItems: null,
    classItems: new Map(),
};

let loadSeq = 0;

function getEventDefinitionsFile(context: vscode.ExtensionContext, mode: '2.0' | '3.0'): string {
    const rel = mode === '3.0' ? EVENT_DEFINITIONS_FILE_30 : EVENT_DEFINITIONS_FILE_20;
    const bundled = path.resolve(context.extensionPath, rel);
    return fs.existsSync(bundled) ? bundled : path.resolve(context.extensionPath, '..', rel);
}

export async function parseEventDefinitions(filePath: string): Promise<Map<string, EventDefinition>> {
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, EventDefinition>;
        return sortEntries(Object.entries(parsed));
    } catch (error) {
        console.warn(`读取事件补全文件失败: ${filePath}`, error);
        return new Map();
    }
}

/** 解析 3.0 MNEvent.d.lua 中的 LuaDoc 事件定义。 */
export async function parseLuaEventDefinitions(filePath: string): Promise<Map<string, EventDefinition>> {
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        return sortEntries(Array.from(parseLuaDefinitions(raw).entries()));
    } catch (error) {
        console.warn(`读取事件补全文件失败: ${filePath}`, error);
        return new Map();
    }
}

/** 将事件键按字典序排序，保证补全列表顺序稳定 */
function sortEntries(entries: [string, EventDefinition][]): Map<string, EventDefinition> {
    entries.sort(([left], [right]) => left.localeCompare(right));
    return new Map(entries);
}

/** 从 LuaDoc 源文本中提取以 `ClassName.fieldName` 为键的事件定义 */
function parseLuaDefinitions(raw: string): Map<string, EventDefinition> {
    const definitions = new Map<string, EventDefinition>();
    let currentClass: EventClass30 | null = null;

    const classRe = /^---\s+@class\s+(TriggerEvent|ObjectEvent)\b/;
    const fieldRe = /^---\s+@field\s+(\w+)\s+\S+\s+@(.+?)(?:\s+\{(.*)\})?\s*$/;

    for (const line of raw.split(/\r?\n/)) {
        const classMatch = classRe.exec(line);
        if (classMatch) {
            currentClass = classMatch[1] as EventClass30;
            continue;
        }

        const fieldMatch = fieldRe.exec(line);
        if (!currentClass || !fieldMatch) {
            continue;
        }

        const [, fieldName, desc, rawParams] = fieldMatch;
        const eventInfo = parseEventInfoParams(rawParams);
        definitions.set(`${currentClass}.${fieldName}`, {
            desc: desc.trim(),
            ...(Object.keys(eventInfo).length > 0 ? { event_info: eventInfo } : {}),
        });
    }

    return definitions;
}

/**
 * 从整份源码中反查某个命名回调注册到了哪些事件。
 * - 3.0：`AddEvent/AddTriggerEvent(TriggerEvent.X, callback)`
 * - 2.0：`ScriptSupportEvent:registerEvent([=[A.B]=], callback)`
 * 命名回调不参与 LuaLS 的泛型推断，这里用第二个参数做反向匹配。
 */
export function findEventKeysForFunction(source: string, functionName: string): string[] {
    const shortName = functionName.split(/[.:]/).pop();
    if (!shortName) {
        return [];
    }

    const keys = new Set<string>();

    const reg30Re = /Add(?:Trigger)?Event\s*\(\s*(TriggerEvent|ObjectEvent)\.(\w+)\s*,\s*([\w.:]+)/g;
    for (const match of source.matchAll(reg30Re)) {
        if (match[3].split(/[.:]/).pop() === shortName) {
            keys.add(`${match[1]}.${match[2]}`);
        }
    }

    const reg20Re = /ScriptSupportEvent\s*:\s*registerEvent\s*\(\s*(?:\[=*\[|['"])([\w.]+)(?:\]=*\]|['"])\s*,\s*([\w.:]+)/g;
    for (const match of source.matchAll(reg20Re)) {
        if (match[2].split(/[.:]/).pop() === shortName) {
            keys.add(match[1]);
        }
    }

    return Array.from(keys);
}

/** 函数声明行：`function A:b(...)` / `local function c(...)` / `d = function(...)` /
 *  `t.e = function(...)`。匿名 `function(...)` 不匹配（无名字，无法反查事件）。 */
const FUNCTION_DECL_RE =
    /^\s*(?:(?:local\s+)?function\s+([\w.:]+)\s*\(([^)]*)\)|([\w.:]+)\s*=\s*function\s*\(([^)]*)\))/;

/** 块级结束关键字（`end` / `until`），按整词匹配，避免误伤 identifier */
const BLOCK_CLOSE_RE = /\b(?:end|until)\b/g;
/** 块级开始关键字：`function` / `if` / `do` / `repeat`。
 *  `for ... do` 与 `while ... do` 只算其中的 `do`，因此这里不计 `for` / `while`；
 *  `if ... then` 只算 `if`，不计 `then`。 */
const BLOCK_OPEN_RE = /\b(?:function|if|do|repeat)\b/g;

/** 去掉行内注释与字符串字面量，避免把 `-- end` / `"end"` 计进块配平 */
function stripCommentsAndStrings(line: string): string {
    return line
        .replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, ' ')
        .replace(/--.*$/, '')
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

/** 统计一行里的块开启/关闭数量 */
function countBlocks(line: string): { opens: number; closes: number } {
    const code = stripCommentsAndStrings(line);
    const opens = code.match(BLOCK_OPEN_RE)?.length ?? 0;
    const closes = code.match(BLOCK_CLOSE_RE)?.length ?? 0;
    return { opens, closes };
}

/**
 * 纯函数版本：在给定行数组中找出包含 `line` 的最内层 `function` 声明。
 *
 * 实现为向上扫描并维护「未闭合块」计数：向上遇到 `end`/`until` 说明下方
 * 有块闭合，计数 +1；遇到 `function`/`if`/`do`/`repeat` 说明该行开启了块，
 * 计数 -1。计数一旦为负，说明该行的块把光标包在里面；此时若该行是函数声明，
 * 即为最内层函数。这样光标在函数体外时不会误判到上方的函数。
 */
export function findEnclosingFunctionInLines(
    lines: readonly string[],
    line: number,
): { name: string; params: string[]; line: number } | null {
    let unclosed = 0;
    for (let lineNo = Math.min(line, lines.length - 1); lineNo >= 0; lineNo--) {
        const text = lines[lineNo];
        const { opens, closes } = countBlocks(text);
        unclosed += closes - opens;

        if (unclosed < 0) {
            const match = FUNCTION_DECL_RE.exec(text);
            if (!match) {
                continue;
            }
            // 两种声明形式各占一组捕获：function name(...) 或 name = function(...)
            const fnName = match[1] ?? match[3];
            const rawParams = match[2] ?? match[4] ?? '';
            const params = rawParams.split(',').map(part => {
                const name = /^\s*([A-Za-z_]\w*)/.exec(part);
                return name ? name[1] : '';
            }).filter(Boolean);
            return { name: fnName, params, line: lineNo };
        }
    }
    return null;
}

/** 找到光标所在（最近的）命名函数及其参数名。
 * 按行缓存：补全 / 代码动作 / 悬浮三个 provider 常在同一行反复触发，
 * 向上块配平扫描无需每次重做（文档版本变化后快照自动失效）。 */
function findEnclosingFunction(
    document: vscode.TextDocument,
    position: vscode.Position,
): { name: string; params: string[]; line: number } | null {
    return cached(document, `enclosingFn:${position.line}`, snapshot =>
        findEnclosingFunctionInLines(snapshot.lines, position.line));
}

/** 找到函数注解应插入的行（已有连续 --- 注释则插在注释块末尾） */
export function findAnnotationInsertLine(lines: readonly string[], functionLine: number): number {
    let line = functionLine;
    while (line > 0 && /^\s*---/.test(lines[line - 1])) {
        line--;
    }
    return line;
}

/** 把事件键转换成注解里使用的 EventInfo 类名（2.0 的事件名点号用下划线表示） */
function eventInfoClassName(eventKey: string, mode: '2.0' | '3.0'): string {
    return mode === '2.0'
        ? `EventInfo.${eventKey.replace(/\./g, '_')}`
        : `EventInfo.${eventKey}`;
}

/**
 * 从函数上方的 `--- @param <name> EventInfo.*` 注解反查事件键。
 * 兼容 3.0 的 `EventInfo.TriggerEvent.X` 和 2.0 的 `EventInfo.Player_ClickBlock`。
 */
export function findAnnotatedEventKeysForParam(
    lines: readonly string[],
    functionLine: number,
    paramName: string,
): string[] {
    const escaped = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*---\\s*@param\\s+${escaped}\\s+EventInfo\\.(\\w+(?:\\.\\w+)*)\\b`);

    for (let i = functionLine - 1; i >= 0 && i >= functionLine - 30; i--) {
        if (!/^\s*---/.test(lines[i])) {
            break;
        }
        const match = re.exec(lines[i]);
        if (match) {
            const name = match[1];
            return [name.includes('.') ? name : name.replace(/_/g, '.')];
        }
    }
    return [];
}

/** 构建事件的 Markdown 文档（描述 + 参数表） */
function buildEventDocumentation(definition: EventDefinition): vscode.MarkdownString {
    const sections: string[] = [];

    if (definition.desc) {
        sections.push(`**${definition.desc}**`);
    }
    if (definition.event_info) {
        const lines = Object.entries(definition.event_info).map(([key, value]) => `- ${key}: ${value}`);
        if (lines.length > 0) {
            sections.push(`参数:\n${lines.join('\n')}`);
        }
    }

    const md = new vscode.MarkdownString(sections.join('\n\n'));
    md.isTrusted = true;
    return md;
}

/** 构建命名回调里的事件字段补全项（按字段名去重） */
function buildEventFieldItems(eventKeys: string[]): vscode.CompletionItem[] {
    const items: vscode.CompletionItem[] = [];
    const seen = new Set<string>();

    for (const eventKey of eventKeys) {
        const definition = state.definitions.get(eventKey);
        if (!definition?.event_info) {
            continue;
        }
        for (const [name, desc] of Object.entries(definition.event_info)) {
            if (seen.has(name)) {
                continue;
            }
            seen.add(name);
            const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Field);
            item.detail = `any · ${desc || definition.desc || `EventInfo.${eventKey}`}`;
            item.documentation = buildEventDocumentation(definition);
            items.push(item);
        }
    }

    const labelOf = (item: vscode.CompletionItem): string =>
        typeof item.label === 'string' ? item.label : item.label.label;
    return items.sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
}

/** 构建 2.0 模式的补全项（键为完整事件名，补全后自动包裹长括号） */
export function buildEventCompletionItems(definitions: Map<string, EventDefinition>): vscode.CompletionItem[] {
    const items: vscode.CompletionItem[] = [];

    for (const [eventName, definition] of definitions) {
        const item = new vscode.CompletionItem(eventName, vscode.CompletionItemKind.Event);
        item.detail = definition.desc ?? 'MiniWorld 事件';
        item.filterText = eventName;
        item.insertText = eventName;
        item.command = {
            command: 'complete.wrapEventBrackets',
            title: '补全事件长括号',
            arguments: [eventName],
        };
        item.documentation = buildEventDocumentation(definition);
        items.push(item);
    }

    return items;
}

/** 构建 3.0 模式指定事件类的补全项（按类名前缀筛选，直接插入字段名） */
export function buildClassCompletionItems(
    definitions: Map<string, EventDefinition>,
    className: EventClass30,
): vscode.CompletionItem[] {
    const prefix = `${className}.`;
    const items: vscode.CompletionItem[] = [];

    for (const [key, definition] of definitions) {
        if (!key.startsWith(prefix)) {
            continue;
        }
        const fieldName = key.substring(prefix.length);
        const item = new vscode.CompletionItem(fieldName, vscode.CompletionItemKind.Event);
        item.detail = definition.desc ?? `MiniWorld ${className} 事件`;
        item.filterText = fieldName;
        item.insertText = fieldName;
        item.documentation = buildEventDocumentation(definition);
        items.push(item);
    }

    return items;
}

/** 取得 3.0 模式下某事件类的补全项，必要时构建并缓存 */
function getClassItems(className: EventClass30): vscode.CompletionItem[] {
    let items = state.classItems.get(className);
    if (!items) {
        items = buildClassCompletionItems(state.definitions, className);
        state.classItems.set(className, items);
    }
    return items;
}

type CompletionContext =
    | { kind: '2.0' }
    | { kind: '3.0'; className: EventClass30 }
    | { kind: 'event-field'; eventKeys: string[] };

/**
 * 判断光标前的补全上下文。
 * - 2.0：`[=[` 与 `]=]` 之间的长括号字符串内
 * - 3.0：`TriggerEvent.` / `ObjectEvent.` 之后
 */
function getCompletionContext(
    document: vscode.TextDocument,
    position: vscode.Position,
    mode: '2.0' | '3.0',
): CompletionContext | null {
    const lineText = document.lineAt(position.line).text;
    const textBefore = lineText.substring(0, position.character);

    if (mode === '3.0') {
        // 前面须为非标识符或行首，避免误匹配 AddTriggerEvent
        const match = /(?:^|[^\w])(TriggerEvent|ObjectEvent)\.[\w.]*$/.exec(textBefore);
        return match ? { kind: '3.0', className: match[1] as EventClass30 } : null;
    }

    const openIdx = textBefore.lastIndexOf('[=[');
    if (openIdx === -1) {
        return null;
    }

    // `[=[` 与光标之间若已出现 `]=]`，说明光标在字符串之外
    if (textBefore.substring(openIdx + 3).includes(']=]')) {
        return null;
    }
    // 光标之后若已有 `]=]`，说明光标在字符串之外
    if (lineText.substring(position.character).includes(']=]')) {
        return null;
    }

    return { kind: '2.0' };
}

/** 汇总某个函数参数可能对应的事件键（注册语句 + LuaDoc 注解）。
 * 结果按文档版本 + 函数 + 参数名缓存，避免 completion/hover/codeAction 三处重复全量扫描。 */
function resolveEventKeysForParam(
    document: vscode.TextDocument,
    fn: { name: string; line: number },
    paramName: string,
): string[] {
    const key = `eventKeys:${fn.name}:${fn.line}:${paramName}`;
    return cached(document, key, snapshot => {
        const keys = new Set([
            ...findEventKeysForFunction(snapshot.source, fn.name),
            ...findAnnotatedEventKeysForParam(snapshot.lines, fn.line, paramName),
        ]);
        return Array.from(keys);
    });
}

/**
 * 识别命名回调里的 `event.` / `e.` 补全上下文。
 * 通过光标所在函数的参数名和该函数被注册到的事件反查字段列表。
 */
function getEventFieldContext(
    document: vscode.TextDocument,
    position: vscode.Position,
    mode: '2.0' | '3.0',
): CompletionContext | null {
    const textBefore = document.lineAt(position.line).text.substring(0, position.character);
    const memberMatch = /(?:^|[^\w])([A-Za-z_]\w*)\.$/.exec(textBefore);
    if (!memberMatch) {
        return null;
    }

    const fn = findEnclosingFunction(document, position);
    if (!fn || !fn.params.includes(memberMatch[1])) {
        return null;
    }

    const eventKeys = resolveEventKeysForParam(document, fn, memberMatch[1]);
    return eventKeys.length > 0 ? { kind: 'event-field', eventKeys } : null;
}

/**
 * 注册事件补全提供者和括号包裹命令。
 * 补全模式由设置项 `miniworld.completion` 控制，设置变化时自动重载对应版本定义。
 */
export function registerEventCompletion(context: vscode.ExtensionContext): vscode.Disposable[] {
    const disposables: vscode.Disposable[] = [];

    async function loadEventDefinitions(): Promise<void> {
        const targetMode = getCompletionMode();
        const seq = ++loadSeq;

        state.mode = targetMode;
        state.ready = false;
        state.definitions = new Map();
        state.flatItems = null;
        state.classItems.clear();

        if (targetMode === 'off') {
            return;
        }

        const filePath = getEventDefinitionsFile(context, targetMode);
        const parser = targetMode === '3.0' ? parseLuaEventDefinitions : parseEventDefinitions;

        try {
            const defs = await parser(filePath);
            if (seq !== loadSeq) {
                return;
            }

            state.definitions = defs;
            // 2.0 一次性构建完整缓存；3.0 按需懒构建，避免为未使用的类付出代价
            if (targetMode === '2.0') {
                state.flatItems = buildEventCompletionItems(defs);
            }
            state.ready = true;
        } catch (error) {
            console.warn('加载事件补全定义失败', error);
        }
    }

    void loadEventDefinitions();

    disposables.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(COMPLETION_MODE_SETTING)) {
                void loadEventDefinitions();
            }
        }),
    );

    disposables.push(
        vscode.languages.registerCompletionItemProvider(
            { language: 'lua' },
            {
                provideCompletionItems(document, position) {
                    if (state.mode === 'off' || !state.ready) {
                        return undefined;
                    }

                    const ctx = getCompletionContext(document, position, state.mode)
                        ?? getEventFieldContext(document, position, state.mode);
                    if (ctx === null) {
                        return undefined;
                    }

                    // 返回缓存项，由 VS Code 基于 filterText 原生过滤；
                    // CompletionList(isIncomplete:false) 让结果被缓存，避免重复触发。
                    if (ctx.kind === '2.0') {
                        return new vscode.CompletionList(state.flatItems ?? [], false);
                    }
                    if (ctx.kind === 'event-field') {
                        return new vscode.CompletionList(buildEventFieldItems(ctx.eventKeys), false);
                    }
                    return new vscode.CompletionList(getClassItems(ctx.className), false);
                },
            },
            '.',
        ),
    );

    disposables.push(
        vscode.languages.registerCodeActionsProvider(
            { language: 'lua' },
            {
                provideCodeActions(document, range) {
                    if (state.mode === 'off' || !state.ready) {
                        return [];
                    }

                    const wordRange = document.getWordRangeAtPosition(range.start, /[A-Za-z_]\w*/);
                    if (!wordRange) {
                        return [];
                    }
                    const beforeWord = document.lineAt(wordRange.start.line).text.substring(
                        0,
                        wordRange.start.character,
                    );
                    const memberMatch = /([A-Za-z_]\w*)\.$/.exec(beforeWord);
                    if (!memberMatch) {
                        return [];
                    }

                    const fn = findEnclosingFunction(document, wordRange.start);
                    if (!fn || !fn.params.includes(memberMatch[1])) {
                        return [];
                    }

                    const paramName = memberMatch[1];
                    const lines = linesOf(document);
                    if (findAnnotatedEventKeysForParam(lines, fn.line, paramName).length > 0) {
                        return [];
                    }

                    const indent = /^\s*/.exec(document.lineAt(fn.line).text)?.[0] ?? '';
                    const insertLine = findAnnotationInsertLine(lines, fn.line);
                    const actions: vscode.CodeAction[] = [];
                    for (const eventKey of resolveEventKeysForParam(document, fn, paramName)) {
                        if (!state.definitions.has(eventKey)) {
                            continue;
                        }
                        const className = eventInfoClassName(eventKey, state.mode === '2.0' ? '2.0' : '3.0');
                        const action = new vscode.CodeAction(
                            `为 ${paramName} 添加 ${className} 类型注解`,
                            vscode.CodeActionKind.QuickFix,
                        );
                        const edit = new vscode.WorkspaceEdit();
                        edit.insert(
                            document.uri,
                            new vscode.Position(insertLine, 0),
                            `${indent}--- @param ${paramName} ${className}\n`,
                        );
                        action.edit = edit;
                        actions.push(action);
                    }
                    return actions;
                },
            },
            { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
        ),
    );

    disposables.push(
        vscode.languages.registerHoverProvider(
            { language: 'lua' },
            {
                provideHover(document, position) {
                    if (state.mode === 'off' || !state.ready) {
                        return undefined;
                    }

                    const wordRange = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
                    if (!wordRange) {
                        return undefined;
                    }
                    const fieldName = document.getText(wordRange);
                    const beforeWord = document.lineAt(wordRange.start.line).text.substring(
                        0,
                        wordRange.start.character,
                    );
                    const memberMatch = /([A-Za-z_]\w*)\.$/.exec(beforeWord);
                    if (!memberMatch) {
                        return undefined;
                    }

                    const fn = findEnclosingFunction(document, wordRange.start);
                    if (!fn || !fn.params.includes(memberMatch[1])) {
                        return undefined;
                    }

                    const details = new Set<string>();
                    for (const eventKey of resolveEventKeysForParam(document, fn, memberMatch[1])) {
                        const definition = state.definitions.get(eventKey);
                        const desc = definition?.event_info?.[fieldName];
                        if (desc) {
                            details.add(desc);
                        }
                    }
                    if (details.size === 0) {
                        return undefined;
                    }

                    const md = new vscode.MarkdownString(
                        `**${fieldName}** · \`any\`\n\n${Array.from(details).join('\n')}`,
                    );
                    md.isTrusted = true;
                    return new vscode.Hover(md, wordRange);
                },
            },
        ),
    );

    disposables.push(
        vscode.commands.registerCommand('complete.wrapEventBrackets', (eventName: unknown) => {
            if (typeof eventName !== 'string' || !eventName) {
                return;
            }

            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                return;
            }

            const document = editor.document;
            const cursor = editor.selection.active;
            const startChar = cursor.character - eventName.length;
            if (startChar < 0) {
                return;
            }

            const lineText = document.lineAt(cursor.line).text;
            const before = lineText.substring(0, startChar);
            const after = lineText.substring(cursor.character);

            const edits = new vscode.WorkspaceEdit();
            const startPos = new vscode.Position(cursor.line, startChar);

            if (!before.endsWith('[=[')) {
                edits.insert(document.uri, startPos, '[=[');
            }
            if (!after.startsWith(']=]')) {
                edits.insert(document.uri, cursor, ']=]');
            }

            if (edits.size > 0) {
                void vscode.workspace.applyEdit(edits);
            }
        }),
    );

    return disposables;
}