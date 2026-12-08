import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
} from "cloudflare:test";
import { describe, it, expect } from "vitest";
// 让 cloudflare:test 的 `env` 包含项目 KV 绑定类型
// 注：不能直接 extends 全局 Env（worker-configuration.d.ts 的全局声明在测试项目里不可见），故显式声明
import worker from "../src/index";

declare module "cloudflare:test" {
	interface ProvidedEnv {
		DESC_DATA: KVNamespace;
		RESEND_API_KEY?: string;
		INIT_BOOTSTRAP_SECRET?: string;
		TURNSTILE_SECRET_KEY?: string;
	}
}

const IncomingRequest = Request as any;

class FakeKV {
	private store = new Map<string, string>();

	async get(key: string): Promise<string | null> {
		return this.store.has(key) ? this.store.get(key)! : null;
	}

	async put(key: string, value: string): Promise<void> {
		this.store.set(key, value);
	}

	async delete(key: string): Promise<void> {
		this.store.delete(key);
	}

	async list(options: { prefix?: string } | string = {}): Promise<{ keys: { name: string }[] }> {
		const prefix = typeof options === "string" ? options : (options.prefix ?? "");
		return { keys: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
	}
}

class FakeRateLimiter {
	private counters = new Map<string, { count: number; start: number }>();

	async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const request = typeof input === "string" || input instanceof URL ? new Request(input, init) : input;
		const body = (await request.json()) as { key: string; windowMs: number; max: number };
		const now = Date.now();
		const current = this.counters.get(body.key);
		const start = current && now - current.start < body.windowMs ? current.start : now;
		const count = current && now - current.start < body.windowMs ? current.count : 0;
		if (count >= body.max) {
			return new Response(JSON.stringify({ limited: true }), { status: 200 });
		}
		this.counters.set(body.key, { count: count + 1, start });
		return new Response(JSON.stringify({ limited: false }), { status: 200 });
	}
}

class FakeRateLimiterNamespace {
	constructor(private readonly stub = new FakeRateLimiter()) {}

	idFromName(_name: string): any {
		return "fake-id";
	}

	get(_id: any): any {
		return this.stub;
	}
}

async function sha256Hex(value: string): Promise<string> {
	const data = new TextEncoder().encode(value);
	const hash = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(hash))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

describe("worker routing", () => {
	it("returns 404 for unknown routes (unit style)", async () => {
		const request = new IncomingRequest("http://example.com/unknown");
		// Create an empty context to pass to `worker.fetch()`.
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		// Wait for all `Promise`s passed to `ctx.waitUntil()` to settle before running test assertions
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("Not Found");
	});

	it("returns 404 for unknown routes (integration style)", async () => {
		const response = await SELF.fetch("https://example.com/unknown");
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("Not Found");
	});
});

describe("reusable token", () => {
	it("keeps the token valid after a successful use so it can be reused", async () => {
		const kv = new FakeKV();
		const token = "reusable-token";
		const tokenHash = await sha256Hex(token);
		await kv.put("token_hash", tokenHash);
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;

		// change-admin-email now requires a verification code sent to the old email
		const missingCodeRequest = new Request("http://example.com/api/change-admin-email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, new_admin_email: "new-admin@example.com" }),
		});
		const missingCodeResponse = await worker.fetch(missingCodeRequest, envStub, createExecutionContext());
		expect(missingCodeResponse.status).toBe(400);

		const firstRequest = new Request("http://example.com/api/change-from-email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, new_from_email: "from@example.com" }),
		});
		const firstResponse = await worker.fetch(firstRequest, envStub, createExecutionContext());

		expect(firstResponse.status).toBe(200);
		expect(await kv.get("token_hash")).toBe(tokenHash);
		expect(await kv.get("token_replace_time")).toBe("2026-01-01T00:00:00.000Z");

		const secondRequest = new Request("http://example.com/api/change-from-email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, new_from_email: "from2@example.com" }),
		});
		const secondResponse = await worker.fetch(secondRequest, envStub, createExecutionContext());
		expect(secondResponse.status).toBe(200);
	});

	it("rate limits reset hash generation for 10 minutes after a recent change", async () => {
		const kv = new FakeKV();
		const token = "cooldown-token";
		const tokenHash = await sha256Hex(token);
		await kv.put("token_hash", tokenHash);
		await kv.put("token_replace_time", new Date(Date.now() - 5 * 60 * 1000).toISOString());
		await kv.put("admin_email", "admin@example.com");
		await kv.put("resend_api_key", "fake-key");
		await kv.put("resend_from", "from@example.com");

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;

		try {
			const request = new Request("http://example.com/api/generate-reset-hash", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token }),
			});
			const response = await worker.fetch(request, { DESC_DATA: kv } as any, createExecutionContext());

			expect(response.status).toBe(429);
			const body = (await response.json()) as { error: string };
			expect(body.error).toContain("rate limited");
			expect(await kv.get("token_hash")).toBe(tokenHash);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("admin email change verification code", () => {
	const CODE_PATTERN = /验证码为：(\d{8})/;

	async function setup(kv: FakeKV, token: string): Promise<void> {
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");
		await kv.put("admin_email", "old-admin@example.com");
		await kv.put("resend_api_key", "fake-key");
		await kv.put("resend_from", "from@example.com");
	}

	async function sendCode(kv: FakeKV, token: string): Promise<string> {
		let sentCode = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			const payload = JSON.parse(init?.body ?? "{}");
			const match = CODE_PATTERN.exec(payload.text ?? "");
			if (match) {
				sentCode = match[1];
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		try {
			const response = await worker.fetch(
				new Request("http://example.com/api/send-admin-email-change-code", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token }),
				}),
				{ DESC_DATA: kv } as any,
				createExecutionContext(),
			);
			expect(response.status).toBe(200);
			return sentCode;
		} finally {
			globalThis.fetch = originalFetch;
		}
	}

	it("stores only a hash of the code and requires it before changing the admin email", async () => {
		const kv = new FakeKV();
		const token = "code-token";
		await setup(kv, token);

		const code = await sendCode(kv, token);
		expect(code).toMatch(/^\d{8}$/);
		expect(await kv.get("admin_email_change_code")).toBe(await sha256Hex(code));
		expect(await kv.get("admin_email_change_code")).not.toBe(code);

		const envStub = { DESC_DATA: kv } as any;

		// wrong code is rejected
		const wrongRequest = new Request("http://example.com/api/change-admin-email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, new_admin_email: "new-admin@example.com", code: "00000000" }),
		});
		const wrongResponse = await worker.fetch(wrongRequest, envStub, createExecutionContext());
		expect(wrongResponse.status).toBe(403);
		expect(await kv.get("admin_email")).toBe("old-admin@example.com");

		// correct code changes the email and clears the code
		const changeRequest = new Request("http://example.com/api/change-admin-email", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, new_admin_email: "new-admin@example.com", code }),
		});
		const changeResponse = await worker.fetch(changeRequest, envStub, createExecutionContext());
		expect(changeResponse.status).toBe(200);
		expect(await kv.get("admin_email")).toBe("new-admin@example.com");
		expect(await kv.get("admin_email_change_code")).toBeNull();
		expect(await kv.get("admin_email_change_code_time")).toBeNull();
	});

	it("locks a token for 10 minutes after 5 invalid codes even across IPs", async () => {
		const kv = new FakeKV();
		const token = "lock-token";
		await setup(kv, token);
		const code = await sendCode(kv, token);
		const envStub = { DESC_DATA: kv } as any;

		for (let i = 0; i < 5; i++) {
			const request = new Request("http://example.com/api/change-admin-email", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": `203.0.113.${i + 1}` },
				body: JSON.stringify({ token, new_admin_email: "new-admin@example.com", code: "00000000" }),
			});
			expect((await worker.fetch(request, envStub, createExecutionContext())).status).toBe(403);
		}

		// 第 6 次即使给出正确验证码，也应先被失败锁定拦下。
		const lockedRequest = new Request("http://example.com/api/change-admin-email", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
			body: JSON.stringify({ token, new_admin_email: "new-admin@example.com", code }),
		});
		const locked = await worker.fetch(lockedRequest, envStub, createExecutionContext());
		expect(locked.status).toBe(429);
		expect(locked.headers.get("Retry-After")).toBe("600");
		expect(await kv.get("admin_email")).toBe("old-admin@example.com");
	});

	it("rate limits sending the admin email change code", async () => {
		const kv = new FakeKV();
		const token = "code-rate-limit-token";
		await setup(kv, token);
		await kv.put("admin_email_change_code_time", new Date(Date.now() - 5 * 1000).toISOString());

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;

		try {
			const request = new Request("http://example.com/api/send-admin-email-change-code", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token }),
			});
			const response = await worker.fetch(request, { DESC_DATA: kv } as any, createExecutionContext());
			expect(response.status).toBe(429);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("write endpoint rate limiting", () => {
	it("limits repeated writes from the same client (token fallback when no IP)", async () => {
		const kv = new FakeKV();
		const token = "rl-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		let lastStatus = 0;
		for (let i = 0; i < 6; i++) {
			const req = new Request("http://example.com/api/change-from-email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, new_from_email: `from${i}@example.com` }),
			});
			lastStatus = (await worker.fetch(req, envStub, createExecutionContext())).status;
		}
		expect(lastStatus).toBe(429);
	});

	it("uses the Durable Object counter when the binding is present", async () => {
		const kv = new FakeKV();
		const token = "do-rl-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv, RATE_LIMITER: new FakeRateLimiterNamespace() } as any;
		let lastStatus = 0;
		for (let i = 0; i < 6; i++) {
			const req = new Request("http://example.com/api/change-from-email", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
				body: JSON.stringify({ token, new_from_email: `do${i}@example.com` }),
			});
			lastStatus = (await worker.fetch(req, envStub, createExecutionContext())).status;
		}
		expect(lastStatus).toBe(429);
		// KV 兜底路径不应被写入
		expect(await kv.get("ratelimit:/api/change-from-email:ip:198.51.100.77")).toBeNull();
	});

	it("limits bulk uploads from the same client", async () => {
		const kv = new FakeKV();
		const token = "rl-upload-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		let lastStatus = 0;
		for (let i = 0; i < 61; i++) {
			const req = new Request("http://example.com/api/upload-id", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, type: "item", data: `bulk-${i}`, payload: { i } }),
			});
			lastStatus = (await worker.fetch(req, envStub, createExecutionContext())).status;
		}
		expect(lastStatus).toBe(429);
	});
});

describe("security hardening", () => {
	it("answers CORS preflight and includes CORS headers on responses", async () => {
		const kv = new FakeKV();
		const envStub = { DESC_DATA: kv } as any;

		const options = new Request("http://example.com/api/upload-id", { method: "OPTIONS" });
		const optionsResponse = await worker.fetch(options, envStub, createExecutionContext());
		expect(optionsResponse.status).toBe(204);
		expect(optionsResponse.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(optionsResponse.headers.get("Access-Control-Allow-Methods")).toContain("POST");

		const download = new Request("http://example.com/api/download?type=item");
		const downloadResponse = await worker.fetch(download, envStub, createExecutionContext());
		expect(downloadResponse.status).toBe(404);
		expect(downloadResponse.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(downloadResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(downloadResponse.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(downloadResponse.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
	});

	it("honors a custom cors_origin from KV", async () => {
		const kv = new FakeKV();
		await kv.put("cors_origin", "https://panel.example.com");
		const envStub = { DESC_DATA: kv } as any;

		const options = new Request("http://example.com/api/upload-id", { method: "OPTIONS" });
		const response = await worker.fetch(options, envStub, createExecutionContext());
		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://panel.example.com");
	});

	it("prefers a fixed CORS_ORIGIN over the KV value", async () => {
		const kv = new FakeKV();
		await kv.put("cors_origin", "https://from-kv.example.com");
		const envStub = { DESC_DATA: kv, CORS_ORIGIN: "https://from-env.example.com" } as any;

		const options = new Request("http://example.com/api/upload-id", { method: "OPTIONS" });
		const response = await worker.fetch(options, envStub, createExecutionContext());
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://from-env.example.com");
	});

	it("rejects requests whose body exceeds the 16MB limit", async () => {
		const kv = new FakeKV();
		const token = "body-limit-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		const request = new Request("http://example.com/api/upload-id", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token, type: "item", data: "huge", payload: { data: "x".repeat(17 * 1024 * 1024) } }),
		});
		const response = await worker.fetch(request, envStub, createExecutionContext());
		expect(response.status).toBe(413);
		const json = (await response.json()) as { error: string };
		expect(json.error).toContain("size limit");
	});
});

describe("upload/download data key", () => {
	it("stores data under data:{type}:{type}_map key and downloads it back by type", async () => {
		const kv = new FakeKV();
		const token = "key-test-token";
		const tokenHash = await sha256Hex(token);
		await kv.put("token_hash", tokenHash);
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		const upload = new Request("http://example.com/api/upload-id", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token,
				type: "item",
				payload: { name: "demo", version: 1 },
			}),
		});
		const uploadResponse = await worker.fetch(upload, envStub, createExecutionContext());
		expect(uploadResponse.status).toBe(200);

		expect(await kv.get("data:item:item_map")).toBe('{"name":"demo","version":1}');
		expect(await kv.get("data:item:item_map.json")).toBeNull();

		const download = new Request("http://example.com/api/download?type=item");
		const downloadResponse = await worker.fetch(download, envStub, createExecutionContext());
		expect(downloadResponse.status).toBe(200);
		expect(await downloadResponse.text()).toBe('{"name":"demo","version":1}');
	});

	it("rejects uploads whose payload exceeds the 8MB limit", async () => {
		const kv = new FakeKV();
		const token = "size-limit-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		const request = new Request("http://example.com/api/upload-id", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token,
				type: "item",
				data: "too-big",
				payload: { data: "x".repeat(8 * 1024 * 1024 + 1) },
			}),
		});
		const response = await worker.fetch(request, envStub, createExecutionContext());
		expect(response.status).toBe(413);
		expect(await kv.get("data:item:item_map")).toBeNull();
	});

	it("allows a payload just under the 8MB limit", async () => {
		const kv = new FakeKV();
		const token = "size-ok-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");

		const envStub = { DESC_DATA: kv } as any;
		const request = new Request("http://example.com/api/upload-id", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token,
				type: "actor",
				data: "ok-size",
				payload: { data: "x".repeat(8 * 1024 * 1024 - 100) },
			}),
		});
		const response = await worker.fetch(request, envStub, createExecutionContext());
		expect(response.status).toBe(200);
		expect(await kv.get("data:actor:actor_map")).not.toBeNull();
	});
});

describe("data versioning and rollback", () => {
	const VALID_VERSION = /^\d{13}-[0-9a-f]{8}$/;

	async function setup(kv: FakeKV, token: string): Promise<any> {
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");
		return { DESC_DATA: kv } as any;
	}

	async function upload(envStub: any, token: string, value: number): Promise<string> {
		const response = await worker.fetch(
			new Request("http://example.com/api/upload-id", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, type: "item", payload: { v: value } }),
			}),
			envStub,
			createExecutionContext(),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { version: string };
		expect(body.version).toMatch(VALID_VERSION);
		return body.version;
	}

	it("keeps a bounded snapshot history and can restore a previous version", async () => {
		const kv = new FakeKV();
		const token = "version-token";
		const envStub = await setup(kv, token);

		const first = await upload(envStub, token, 1);
		const second = await upload(envStub, token, 2);
		expect(second).not.toBe(first);

		const current = await kv.get("data:item:item_map");
		expect(current).toBe('{"v":2}');

		const rollback = await worker.fetch(
			new Request("http://example.com/api/rollback-id", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, type: "item", version: first }),
			}),
			envStub,
			createExecutionContext(),
		);
		expect(rollback.status).toBe(200);
		expect(await kv.get("data:item:item_map")).toBe('{"v":1}');
	});

	it("rejects an invalid version id and prunes old snapshots", async () => {
		const kv = new FakeKV();
		const token = "version-prune-token";
		const envStub = await setup(kv, token);

		const invalid = await worker.fetch(
			new Request("http://example.com/api/rollback-id", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, type: "item", version: "not-a-version" }),
			}),
			envStub,
			createExecutionContext(),
		);
		expect(invalid.status).toBe(400);

		for (let i = 0; i < 7; i++) {
			await upload(envStub, token, i);
		}
		const listed = await kv.list("data:item:item_map:version:");
		expect(listed.keys.length).toBe(5);
	});
});

describe("token bootstrap hardening", () => {
	const BOOTSTRAP = "bootstrap-secret";
	async function prepareMailConfig(kv: FakeKV): Promise<void> {
		await kv.put("admin_email", "admin@example.com");
		await kv.put("resend_api_key", "fake-key");
		await kv.put("resend_from", "from@example.com");
	}

	function resetHashRequest(withBootstrap = false, turnstileResponse = ""): Request {
		return new Request("http://example.com/api/generate-reset-hash", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(withBootstrap ? { "X-Init-Bootstrap-Secret": BOOTSTRAP } : {}),
			},
			body: JSON.stringify(turnstileResponse ? { cf_turnstile_response: turnstileResponse } : {}),
		});
	}

	function bootstrapEnv(kv: FakeKV): any {
		return { DESC_DATA: kv, INIT_BOOTSTRAP_SECRET: BOOTSTRAP };
	}

	it("rejects first-time token issuance without the bootstrap secret", async () => {
		const kv = new FakeKV();
		await prepareMailConfig(kv);

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any) => {
			if (String(input).includes("challenges.cloudflare.com")) {
				return new Response(JSON.stringify({ success: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		try {
			// 先过 Turnstile，才能单独验证「缺引导密钥」的拒绝路径。
			const envWithTurnstile = { DESC_DATA: kv, TURNSTILE_SECRET_KEY: "turnstile-secret" } as any;
			const response = await worker.fetch(resetHashRequest(false, "valid-turnstile-token"), envWithTurnstile, createExecutionContext());
			expect(response.status).toBe(403);
			const body = (await response.json()) as { error: string };
			expect(body.error).toContain("bootstrap secret");
			expect(await kv.get("token_hash")).toBeNull();
			expect(await kv.get("token_initialized")).toBeNull();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("allows the very first token with the bootstrap secret", async () => {
		const kv = new FakeKV();
		await prepareMailConfig(kv);

		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
		try {
			const response = await worker.fetch(resetHashRequest(true), bootstrapEnv(kv), createExecutionContext());
			expect(response.status).toBe(200);
			expect(await kv.get("token_hash")).toBeTruthy();
			// 置位后，后续再丢失 hash 也不会被当成首次初始化
			expect(await kv.get("token_initialized")).toBe("1");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("refuses to issue a token when token_hash vanished after initialization", async () => {
		const kv = new FakeKV();
		await prepareMailConfig(kv);
		// 已初始化过，但 token_hash 被删/丢失
		await kv.put("token_initialized", "1");

		let resetMailSent = false;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			const payload = JSON.parse(init?.body ?? "{}");
			if (String(payload.subject ?? "").includes("令牌更换")) {
				resetMailSent = true;
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		try {
			const response = await worker.fetch(resetHashRequest(true), bootstrapEnv(kv), createExecutionContext());
			expect(response.status).toBe(403);
			expect(await kv.get("token_hash")).toBeNull();
			// 拒绝路径不应签发新 token 邮件（高信号告警邮件不算）
			expect(resetMailSent).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("cooldowns critical alert emails for repeated token_hash_missing events", async () => {
		const kv = new FakeKV();
		await prepareMailConfig(kv);
		await kv.put("token_initialized", "1");

		let emails = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any) => {
			if (String(input).includes("api.resend.com")) {
				emails++;
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		try {
			const envStub = bootstrapEnv(kv);
			expect((await worker.fetch(resetHashRequest(true), envStub, createExecutionContext())).status).toBe(403);
			expect((await worker.fetch(resetHashRequest(true), envStub, createExecutionContext())).status).toBe(403);
			expect(emails).toBe(1);
			expect(await kv.get("alert_last:token_hash_missing")).toBeTruthy();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("requires Turnstile for token-less calls that are not bootstrapped", async () => {
		const kv = new FakeKV();
		await prepareMailConfig(kv);
		await kv.put("token_hash", await sha256Hex("anything"));
		await kv.put("token_replace_time", new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString());

		let verified = false;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any) => {
			if (String(input).includes("challenges.cloudflare.com")) {
				verified = true;
				return new Response(JSON.stringify({ success: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;
		try {
			let response = await worker.fetch(resetHashRequest(false), { DESC_DATA: kv, TURNSTILE_SECRET_KEY: "turnstile-secret" } as any, createExecutionContext());
			expect(response.status).toBe(403);
			expect(verified).toBe(false);

			response = await worker.fetch(resetHashRequest(false, "valid-turnstile-token"), { DESC_DATA: kv, TURNSTILE_SECRET_KEY: "turnstile-secret" } as any, createExecutionContext());
			expect(response.status).toBe(200);
			expect(verified).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("edge rate limiting hardening", () => {
	const BOOTSTRAP = "bootstrap-secret";
	function envStub(kv: FakeKV): any {
		return { DESC_DATA: kv, INIT_BOOTSTRAP_SECRET: BOOTSTRAP };
	}
	function request(ip: string): Request {
		// 带引导密钥，跳过 Turnstile；本组只验证 per-IP 计数。
		return new Request("http://example.com/api/generate-reset-hash", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"CF-Connecting-IP": ip,
				"X-Init-Bootstrap-Secret": BOOTSTRAP,
			},
			body: JSON.stringify({}),
		});
	}

	it("limits unauthenticated reset-hash calls per IP and answers 429 with Retry-After", async () => {
		const kv = new FakeKV();
		// 不配置 admin_email：每次请求都会在 per-IP 检查通过后落到 500，
		// 这样能单独验证 per-IP 计数，又不触发真实的 token 轮换或发信。
		let lastStatus = 0;
		let lastResponse: Response | null = null;
		for (let i = 0; i < 4; i++) {
			lastResponse = await worker.fetch(request("203.0.113.7"), envStub(kv), createExecutionContext());
			lastStatus = lastResponse.status;
		}
		// 前 3 次在窗口内，第 4 次被 per-IP 限流拦下
		expect(lastStatus).toBe(429);
		expect(lastResponse!.headers.get("Retry-After")).toBe("600");
	});

	it("does not let a different IP share the same rate-limit bucket", async () => {
		const kv = new FakeKV();
		const call = async (ip: string) => worker.fetch(request(ip), envStub(kv), createExecutionContext());
		// 同一 IP 3 次后应触发限流；换一个 IP 仍能通过 per-IP 检查（落到配置缺失的 500）
		for (let i = 0; i < 3; i++) {
			await call("198.51.100.1");
		}
		expect((await call("198.51.100.1")).status).toBe(429);
		expect((await call("198.51.100.2")).status).toBe(500);
	});
});

describe("download caching", () => {
	it("returns Cache-Control and a content ETag, and answers 304 for a matching If-None-Match", async () => {
		const kv = new FakeKV();
		await kv.put("data:item:item_map", JSON.stringify({ "1": { name: "apple" } }));
		const envStub = { DESC_DATA: kv } as any;

		const first = await worker.fetch(
			new Request("http://example.com/api/download?type=item"),
			envStub,
			createExecutionContext(),
		);
		expect(first.status).toBe(200);
		expect(first.headers.get("Cache-Control")).toBe("public, max-age=300");
		const etag = first.headers.get("ETag");
		expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
		await first.text();

		const second = await worker.fetch(
			new Request("http://example.com/api/download?type=item", { headers: { "If-None-Match": etag! } }),
			envStub,
			createExecutionContext(),
		);
		expect(second.status).toBe(304);

		// 内容变化后 ETag 必须变化，避免客户端拿到过期的 304
		await kv.put("data:item:item_map", JSON.stringify({ "1": { name: "apple" }, "2": { name: "pear" } }));
		const third = await worker.fetch(
			new Request("http://example.com/api/download?type=item", { headers: { "If-None-Match": etag! } }),
			envStub,
			createExecutionContext(),
		);
		expect(third.status).toBe(200);
		expect(third.headers.get("ETag")).not.toBe(etag);
	});

	it("serves repeat downloads from the edge cache until upload invalidates it", async () => {
		const kv = new FakeKV();
		const token = "cache-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");
		await kv.put("data:item:item_map", JSON.stringify({ v: 1 }));
		const envStub = { DESC_DATA: kv } as any;
		// 用独立 host 隔离于其他用例的缓存键
		const base = "http://cache-isolation.example.com";

		const first = await worker.fetch(
			new Request(`${base}/api/download?type=item`),
			envStub,
			createExecutionContext(),
		);
		expect(await first.text()).toBe(JSON.stringify({ v: 1 }));

		// 直接改 KV 模拟数据更新：边缘缓存仍应命中旧内容
		await kv.put("data:item:item_map", JSON.stringify({ v: 2 }));
		const cached = await worker.fetch(
			new Request(`${base}/api/download?type=item`),
			envStub,
			createExecutionContext(),
		);
		expect(await cached.text()).toBe(JSON.stringify({ v: 1 }));

		// 走上传接口后缓存被清除，下一次下载应拿到新内容
		const upload = await worker.fetch(
			new Request(`${base}/api/upload-id`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token, type: "item", payload: { v: 3 } }),
			}),
			envStub,
			createExecutionContext(),
		);
		expect(upload.status).toBe(200);

		const fresh = await worker.fetch(
			new Request(`${base}/api/download?type=item`),
			envStub,
			createExecutionContext(),
		);
		expect(await fresh.text()).toBe(JSON.stringify({ v: 3 }));
	});
});

describe("resend API key secret", () => {
	it("prefers the RESEND_API_KEY secret over the legacy KV value", async () => {
		const kv = new FakeKV();
		const token = "secret-token";
		await kv.put("token_hash", await sha256Hex(token));
		await kv.put("token_replace_time", "2026-01-01T00:00:00.000Z");
		await kv.put("admin_email", "admin@example.com");
		await kv.put("resend_api_key", "legacy-kv-key");
		await kv.put("resend_from", "from@example.com");

		let capturedAuth = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, init?: any) => {
			const headers = init?.headers ?? input?.headers ?? {};
			capturedAuth = headers.Authorization ?? headers.get?.("Authorization") ?? "";
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as typeof fetch;

		try {
			const envStub = { DESC_DATA: kv, RESEND_API_KEY: "secret-key" } as any;
			const response = await worker.fetch(
				new Request("http://example.com/api/send-admin-email-change-code", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token }),
				}),
				envStub,
				createExecutionContext(),
			);
			expect(response.status).toBe(200);
			expect(capturedAuth).toBe("Bearer secret-key");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
