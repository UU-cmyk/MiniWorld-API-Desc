import { existsSync } from "node:fs";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// 本地那份 wrangler.jsonc 带真实 KV namespace id，已被 .gitignore 排除；
// CI 与新克隆只有 wrangler.example.jsonc。测试全部使用自建的 env 桩，
// 不依赖真实绑定，因此缺少个人配置时回退到示例，否则 pool 初始化会 ENOENT。
const configPath = existsSync("./wrangler.jsonc") ? "./wrangler.jsonc" : "./wrangler.example.jsonc";

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath },
			},
		},
	},
});
