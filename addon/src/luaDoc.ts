/**
 * MiniWorld LuaDoc 解析器（纯函数，无 vscode / fs 依赖）
 *
 * 单独成模块的原因：
 * 1. 构建期脚本（scripts/gen-api-index.mjs）需要复用同一份解析逻辑生成 api-index.json；
 * 2. 运行时若索引缺失，apiSearch 也回退到这里，保证「生成」与「回退」两条路径结果一致。
 *
 * 本文件不得 import vscode 或 node:fs —— 否则无法在纯 Node 脚本中加载。
 */

/** 声明版本 */
export type DeclVersion = '2.0' | '3.0';

/** API 参数 */
export interface ApiParam {
    name: string;
    type: string;
    desc: string;
}

/** API 返回值 */
export interface ApiReturn {
    type: string;
    desc: string;
}

/** 枚举/事件字段 */
export interface ApiField {
    name: string;
    type: string;
    desc: string;
}

/** 搜索条目 */
export interface ApiItem {
    name: string;
    kind: 'function' | 'enum' | 'event';
    module: string;
    version: DeclVersion;
    description: string;
    parameters: ApiParam[];
    returns: ApiReturn[];
    fields: ApiField[];
    /** 声明文件路径（索引里是相对 declarations 根的路径，运行时替换为绝对路径） */
    sourceFile: string;
    /** 函数所在行号（1 起；JSON 事件为 -1） */
    sourceLine: number;
    /** 类名前缀（如 Player:getPos 的 "Player"），undefined 表示非类方法 */
    className?: string;
}

// 模块级正则常量（避免热路径中重复创建 RegExp）
const RE_CLASS_LINE = /^---\s*@class (\w+)\s*@?(.*)$/;
// 类型可能是 `any`、`EventInfo.TriggerEvent.GameStart`、`fun(event: T)`、`table {x: number}` 等，
// 统一按「非空白字符 + 可选说明」解析，避免带点号/函数签名/结构体的类型被漏掉。
const RE_FIELD_LINE = /^---\s*@field (\w+)\s+(\S+)(?:\s+@([\s\S]*))?$/;
const RE_OTHER_ANNOTATION = /^---\s*@/;
const RE_FUNC_LINE = /(?:function\s+(?:(\w+):)?(\w+)\s*\(|(\w+)\s*=\s*function\s*\()/;
const RE_PARAM_FULL = /^---\s*@param (\w+)\s+(.+?)\s+@(.+)$/;
const RE_PARAM_SIMPLE = /^---\s*@param (\w+)\s+(.+)$/;
const RE_RETURN_FULL = /^---\s*@return (.+?)\s+@(.+)$/;
const RE_RETURN_SIMPLE = /^---\s*@return (.+)$/;
const RE_DESC_LINE = /^--- (.+)$/;

/**
 * 解析 `{blockid:方块类型, x,y,z:事件位置}` 形式的参数列表。
 * 分组名共享同一个说明。eventCompletion 与 apiSearch 共用这一份实现。
 */
export function parseEventInfoParams(rawParams: string | undefined): Record<string, string> {
    const eventInfo: Record<string, string> = {};
    if (!rawParams) {
        return eventInfo;
    }

    const paramRegex = /([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:\s*([^,]*)/g;
    let m: RegExpExecArray | null;
    while ((m = paramRegex.exec(rawParams)) !== null) {
        const desc = m[2].trim();
        for (const name of m[1].split(',')) {
            const trimmed = name.trim();
            if (trimmed) {
                eventInfo[trimmed] = desc;
            }
        }
    }
    return eventInfo;
}

/**
 * 解析事件字段描述中的参数信息
 * 格式：描述文本 {param1:说明, param2:说明, ...}
 */
function parseEventFieldDesc(raw: string): { cleanDesc: string; eventInfo: Record<string, string> | null } {
    const braceStart = raw.lastIndexOf('{');
    const braceEnd = raw.lastIndexOf('}');
    if (braceStart === -1 || braceEnd <= braceStart) {
        return { cleanDesc: raw, eventInfo: null };
    }

    const cleanDesc = raw.substring(0, braceStart).trim();
    const eventInfo = parseEventInfoParams(raw.substring(braceStart + 1, braceEnd));

    return { cleanDesc: cleanDesc || raw, eventInfo: Object.keys(eventInfo).length > 0 ? eventInfo : null };
}

/** 模块名：去掉 `MN` 前缀与 `.d.lua` 后缀 */
function moduleNameOf(fileName: string): string {
    return fileName.replace(/\.d\.lua$/, '').replace(/^MN/, '');
}

/**
 * 从 `.d.lua` 文本解析出所有 API 条目。
 *
 * @param content  文件全文
 * @param fileName 文件名（如 `MNPlayer.d.lua`），用于推导模块名与事件文件判定
 * @param sourceFile 写入条目的路径（索引用相对路径，运行时用绝对路径）
 * @param version  声明版本
 */
export function parseLuaDocContent(
    content: string,
    fileName: string,
    sourceFile: string,
    version: DeclVersion,
): ApiItem[] {
    const items: ApiItem[] = [];
    const lines = content.split(/\r?\n/);
    const moduleName = moduleNameOf(fileName);

    // 解析枚举 / 事件（@class 块下的 @field）
    const isEventFile = fileName === 'MNEvent.d.lua';
    let i = 0;
    while (i < lines.length) {
        const classMatch = lines[i].match(RE_CLASS_LINE);
        if (classMatch) {
            const enumName = classMatch[1];
            const classDesc = classMatch[2].trim();
            const fields: ApiField[] = [];
            let j = i + 1;
            while (j < lines.length) {
                const fieldMatch = lines[j].match(RE_FIELD_LINE);
                if (fieldMatch) {
                    const rawDesc = fieldMatch[3] ? fieldMatch[3].trim() : '';
                    if (isEventFile) {
                        // 解析 3.0 事件参数：描述 {param1:说明, param2:说明, ...}
                        const parsed = parseEventFieldDesc(rawDesc);
                        fields.push({
                            name: fieldMatch[1],
                            type: parsed.eventInfo ? 'event|' + JSON.stringify(parsed.eventInfo) : fieldMatch[2],
                            desc: parsed.cleanDesc,
                        });
                    } else {
                        fields.push({
                            name: fieldMatch[1],
                            type: fieldMatch[2],
                            desc: rawDesc,
                        });
                    }
                    j++;
                } else if (RE_OTHER_ANNOTATION.test(lines[j].trim())) {
                    // 其他注解，跳过
                    j++;
                } else {
                    break;
                }
            }

            if (fields.length > 0) {
                const kind = isEventFile ? 'event' : 'enum';
                items.push({
                    name: enumName,
                    kind,
                    module: moduleName,
                    version,
                    description: classDesc || `${enumName} 枚举`,
                    parameters: [],
                    returns: [],
                    fields,
                    sourceFile,
                    sourceLine: i + 1,
                });
            }
            i = j;
            continue;
        }
        i++;
    }

    // 解析函数 / 方法
    i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const funcMatch = line.match(RE_FUNC_LINE);
        if (funcMatch) {
            const className = funcMatch[1]; // 类名（如 Player: 中的 Player）
            const funcName = funcMatch[2] || funcMatch[3];
            if (!funcName || funcName === 'function') { i++; continue; }

            let description = '';
            const params: ApiParam[] = [];
            const returns: ApiReturn[] = [];

            // 向上收集注释
            let j = i - 1;
            while (j >= 0 && lines[j].trim().startsWith('---')) {
                const commentLine = lines[j].trim();

                const paramMatch = commentLine.match(RE_PARAM_FULL);
                if (paramMatch) {
                    params.unshift({
                        name: paramMatch[1],
                        type: paramMatch[2],
                        desc: paramMatch[3].trim(),
                    });
                    j--;
                    continue;
                }

                const paramSimple = commentLine.match(RE_PARAM_SIMPLE);
                if (paramSimple) {
                    params.unshift({
                        name: paramSimple[1],
                        type: paramSimple[2],
                        desc: '',
                    });
                    j--;
                    continue;
                }

                const returnMatch = commentLine.match(RE_RETURN_FULL);
                if (returnMatch) {
                    returns.unshift({
                        type: returnMatch[1],
                        desc: returnMatch[2].trim(),
                    });
                    j--;
                    continue;
                }

                const returnSimple = commentLine.match(RE_RETURN_SIMPLE);
                if (returnSimple) {
                    returns.unshift({ type: returnSimple[1], desc: '' });
                    j--;
                    continue;
                }

                // 纯描述行（自下而上遍历，向前插入以保持顺序）
                const descMatch = commentLine.match(RE_DESC_LINE);
                if (descMatch && !descMatch[1].startsWith('@') && !descMatch[1].startsWith('class ')) {
                    const descLine = descMatch[1].trim();
                    description = descLine + (description ? '\n' + description : '');
                }
                j--;
            }

            items.push({
                name: funcName,
                kind: 'function',
                module: moduleName,
                className: className || undefined,
                version,
                description,
                parameters: params,
                returns,
                fields: [],
                sourceFile,
                sourceLine: i + 1,
            });
        }
        i++;
    }

    return items;
}

/** 解析事件 JSON（按第二个点号前的部分分组，如 "Game.AnyPlayer.EnterGame" → "Game.AnyPlayer"） */
export function parseJsonEventsContent(
    raw: string,
    sourceFile: string,
    version: DeclVersion,
): ApiItem[] {
    const items: ApiItem[] = [];
    const parsed = JSON.parse(raw) as Record<string, { desc?: string; event_info?: Record<string, string> }>;

    // 按第二个点号前的部分分组
    const groups = new Map<string, {
        subEvents: Array<{ name: string; desc: string; event_info: Record<string, string> }>;
    }>();

    for (const [eventName, def] of Object.entries(parsed)) {
        const firstDot = eventName.indexOf('.');
        const secondDot = firstDot > 0 ? eventName.indexOf('.', firstDot + 1) : -1;

        // 仅 >=2 个点号才分组，否则保持扁平
        if (secondDot > 0) {
            const groupName = eventName.substring(0, secondDot);
            const subName = eventName.substring(secondDot + 1);
            if (!groups.has(groupName)) {
                groups.set(groupName, { subEvents: [] });
            }
            groups.get(groupName)!.subEvents.push({
                name: subName,
                desc: def.desc ?? '',
                event_info: def.event_info ?? {},
            });
        } else {
            // 0 或 1 个点号 → 独立条目
            const module = firstDot > 0 ? eventName.substring(0, firstDot) : 'Event';
            const fields: ApiField[] = [];
            if (def.event_info) {
                for (const [pn, pd] of Object.entries(def.event_info)) {
                    fields.push({ name: pn, type: 'any', desc: pd });
                }
            }
            items.push({
                name: eventName,
                kind: 'event',
                module,
                version,
                description: def.desc ?? '',
                parameters: [],
                returns: [],
                fields,
                sourceFile,
                sourceLine: -1,
            });
        }
    }

    for (const [groupName, group] of groups.entries()) {
        const dotIdx = groupName.indexOf('.');
        const module = dotIdx > 0 ? groupName.substring(0, dotIdx) : 'Event';

        // 将子事件数据以 event| 编码序列化到 field.type，供 detail 页使用
        const fieldsWithData: ApiField[] = group.subEvents.map(se => ({
            name: se.name,
            type: se.event_info && Object.keys(se.event_info).length > 0
                ? 'event|' + JSON.stringify(se.event_info)
                : 'event',
            desc: se.desc,
        }));

        const groupDesc = group.subEvents.map(se => se.desc).filter(Boolean).join('；') || `${groupName} 事件组`;

        items.push({
            name: groupName,
            kind: 'event',
            module,
            version,
            description: groupDesc,
            parameters: [],
            returns: [],
            fields: fieldsWithData,
            sourceFile,
            sourceLine: -1,
        });
    }

    return items;
}
