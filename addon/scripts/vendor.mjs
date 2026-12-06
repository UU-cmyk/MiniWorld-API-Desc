/**
 * 把 marked 的浏览器构建复制到 webview/vendor/。
 *
 * 为什么要复制：marked 只在 webview 里以 <script> 形式使用，不走 import，
 * 因此 esbuild 不会打包它。若直接从 node_modules 读取，整个 node_modules
 * 就必须随扩展分发（实测占 vsix 体积 ~48%）。复制成 webview 静态资源后，
 * marked / fuse.js 都可降为 devDependencies，node_modules 不进包。
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const addonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(addonRoot, 'node_modules', 'marked', 'lib', 'marked.umd.js');
const targetDir = path.join(addonRoot, 'webview', 'vendor');
const target = path.join(targetDir, 'marked.umd.js');

if (!existsSync(source)) {
    // 依赖未安装时跳过：webview 侧有降级实现，扩展仍可运行
    console.warn(`[vendor] 未找到 ${source}，跳过（请先执行 npm install）`);
    process.exit(0);
}

mkdirSync(targetDir, { recursive: true });
copyFileSync(source, target);
console.log(`[vendor] marked.umd.js -> ${path.relative(addonRoot, target)}`);
