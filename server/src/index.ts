/// <reference types="@cloudflare/workers-types" />

interface Env {
	DESC_DATA: KVNamespace;
	// Resend API Key 可从 Worker secret 注入；未配置时回退到 KV 中的历史值，
	// 便于平滑迁移（secret 优先级高于 KV）。
	RESEND_API_KEY?: string;
	// 首次初始化引导密钥：只有带这个 header 才允许「KV 从未初始化」时无 token 领走第一个 token。
	// 同时作为管理脚本的免 Turnstile 通道。
	INIT_BOOTSTRAP_SECRET?: string;
	// Turnstile secret：仅对「无 token」的 generate-reset-hash 调用强制人机验证。
	TURNSTILE_SECRET_KEY?: string;
	// 可选：原子限流 Durable Object。未绑定时回退到 KV 尽力而为限流。
	RATE_LIMITER?: DurableObjectNamespace;
	// 可选：固定 CORS 来源。设置后优先于 KV 的 cors_origin，且预检不再读 KV。
	CORS_ORIGIN?: string;
}

// 单个 Durable Object 串行处理所有计数，读-改-写天然原子，不会被跨 POP 并发击穿。
// 免费额度对这种低频管理接口足够；失败时由调用方回退到 KV。
export class RateLimiter {
	private readonly state: DurableObjectState;

	constructor(state: DurableObjectState) {
		this.state = state;
	}

	async fetch(request: Request): Promise<Response> {
		if (request.method !== 'POST') {
			return new Response('Method Not Allowed', { status: 405 });
		}
		let body: { key?: unknown; windowMs?: unknown; max?: unknown };
		try {
			body = await request.json();
		} catch {
			return jsonResponse({ limited: false }, 400);
		}
		const key = typeof body.key === 'string' ? body.key : '';
		const windowMs = typeof body.windowMs === 'number' && body.windowMs > 0 ? body.windowMs : 0;
		const max = typeof body.max === 'number' && body.max > 0 ? body.max : 0;
		if (!key || !windowMs || !max) {
			return jsonResponse({ limited: false }, 400);
		}

		const now = Date.now();
		const counters = (await this.state.storage.get<Record<string, { count: number; start: number; windowMs: number }>>('counters')) ?? {};
		// 顺带清理所有窗口已过期的键，避免长期积累。
		for (const [existingKey, entry] of Object.entries(counters)) {
			if (now - entry.start >= (entry.windowMs || windowMs)) {
				delete counters[existingKey];
			}
		}

		const current = counters[key];
		const start = current && now - current.start < windowMs ? current.start : now;
		const count = current && now - current.start < windowMs ? current.count : 0;
		if (count >= max) {
			return jsonResponse({ limited: true }, 200);
		}
		counters[key] = { count: count + 1, start, windowMs };
		await this.state.storage.put('counters', counters);
		return jsonResponse({ limited: false }, 200);
	}
}

// 统一读取 Resend API Key：secret 优先，KV 兜底。
async function getResendApiKey(env: Env): Promise<string | null> {
	return env.RESEND_API_KEY || (await env.DESC_DATA.get('resend_api_key'));
}

type Kind = 'item' | 'buff' | 'actor';

const ROUTE_GENERATE_HASH = '/api/generate-reset-hash';
const ROUTE_CHANGE_ADMIN_EMAIL = '/api/change-admin-email';
const ROUTE_SEND_ADMIN_CHANGE_CODE = '/api/send-admin-email-change-code';
const ROUTE_CHANGE_FROM_EMAIL = '/api/change-from-email';
const ROUTE_UPLOAD_ID = '/api/upload-id';
const ROUTE_ROLLBACK_ID = '/api/rollback-id';
const ROUTE_DOWNLOAD = '/api/download';

// 每次上传保留的快照数量（不含当前值），用于误覆盖回滚。
const MAX_DATA_VERSIONS = 5;

const TOKEN_CHANGE_RATE_LIMIT_MS = 10 * 60 * 1000;
const ADMIN_CHANGE_CODE_RATE_LIMIT_MS = 60 * 1000;
const ADMIN_CHANGE_CODE_TTL_MS = 10 * 60 * 1000;

const BOOTSTRAP_HEADER = 'X-Init-Bootstrap-Secret';
const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ADMIN_CODE_FAILURE_LIMIT = 5;
const ADMIN_CODE_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;

const PAYLOAD_MAX_BYTES = 8 * 1024 * 1024; // 上传 payload 大小上限 8MB
const REQUEST_BODY_MAX_BYTES = 16 * 1024 * 1024; // 请求体大小上限 16MB

const MIN_TOKEN_ROTATE_DAYS = 30;
const DEFAULT_TOKEN_ROTATE_DAYS = 30;

const CORS_CACHE_TTL_MS = 5 * 60 * 1000;

// 纯 JSON API 的保守响应头：不允许嗅探、不引用来源、不加载任何子资源。
const SECURITY_HEADERS: Record<string, string> = {
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

// 下载接口缓存策略：KV 无法主动 purge，上传后该层最多陈旧 5 分钟
const DOWNLOAD_CACHE_CONTROL = 'public, max-age=300';

// 首次初始化标志：区分「从未生成过 token」与「token_hash 丢失」
const TOKEN_INITIALIZED_KEY = 'token_initialized';

const encoder = new TextEncoder();

interface RateLimitRule {
	windowMs: number;
	max: number;
}

// 写接口按客户端（IP 优先，无 IP 时退化为 token 指纹）的滑动窗口限流。
// 发邮件接口单独收紧：全局冷却（token_replace_time / code_time）是「谁先到谁占用」，
// 攻击者用不同 IP 轮换就能持续占住冷却，让合法管理员无法发信、并耗尽 Resend 额度；
// 加上 per-IP 限流后，单个来源无法反复触发，还需配合 Dashboard 的 WAF 按 IP 限速。
const WRITE_RATE_LIMITS: Record<string, RateLimitRule> = {
	[ROUTE_GENERATE_HASH]: { windowMs: 10 * 60 * 1000, max: 3 },
	[ROUTE_CHANGE_ADMIN_EMAIL]: { windowMs: 60 * 1000, max: 5 },
	[ROUTE_SEND_ADMIN_CHANGE_CODE]: { windowMs: 60 * 1000, max: 3 },
	[ROUTE_CHANGE_FROM_EMAIL]: { windowMs: 60 * 1000, max: 5 },
	[ROUTE_UPLOAD_ID]: { windowMs: 60 * 1000, max: 60 },
	[ROUTE_ROLLBACK_ID]: { windowMs: 60 * 1000, max: 5 },
};

type RouteHandler = (request: Request, env: Env, url: URL) => Promise<Response>;

// 路由表：路径 -> { 方法, 处理函数 }
const ROUTES = new Map<string, { method: 'GET' | 'POST'; handler: RouteHandler }>([
	[ROUTE_GENERATE_HASH, { method: 'POST', handler: handleGenerateResetHash }],
	[ROUTE_CHANGE_ADMIN_EMAIL, { method: 'POST', handler: handleChangeAdminEmail }],
	[ROUTE_SEND_ADMIN_CHANGE_CODE, { method: 'POST', handler: handleSendAdminChangeCode }],
	[ROUTE_CHANGE_FROM_EMAIL, { method: 'POST', handler: handleChangeFromEmail }],
	[ROUTE_UPLOAD_ID, { method: 'POST', handler: handleUpload }],
	[ROUTE_ROLLBACK_ID, { method: 'POST', handler: handleRollback }],
	[ROUTE_DOWNLOAD, { method: 'GET', handler: handleDownload }],
]);

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// CORS 预检最先返回；配置 CORS_ORIGIN 后这里不再读 KV。
		if (request.method === 'OPTIONS') {
			const origin = await getCorsOrigin(env);
			return new Response(null, { status: 204, headers: { ...corsHeaders(origin), ...SECURITY_HEADERS } });
		}

		const route = ROUTES.get(url.pathname);
		let response: Response;
		if (!route || route.method !== request.method) {
			response = new Response('Not Found', { status: 404 });
		} else {
			try {
				response = await route.handler(request, env, url);
			} catch (error) {
				auditLog('unhandled_error', { route: url.pathname, error: String(error) });
				ctx.waitUntil(notifyCritical(env, 'unhandled_error', { route: url.pathname, error: String(error) }));
				response = jsonResponse({ error: 'Internal Server Error' }, 500);
			}
		}

		// 统一附加 CORS 与安全响应头
		const headers = new Headers(response.headers);
		const origin = await getCorsOrigin(env);
		for (const [name, value] of Object.entries({ ...corsHeaders(origin), ...SECURITY_HEADERS })) {
			headers.set(name, value);
		}
		return new Response(response.body, { status: response.status, headers });
	},

	async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
		await handleScheduled(env);
	},
} satisfies ExportedHandler<Env>;

async function handleGenerateResetHash(request: Request, env: Env): Promise<Response> {
	// per-IP 限流放在所有 KV 读取与发信之前：该接口无鉴权入口，是额度耗尽与
	// 邮件轰炸的主要目标。token 可能为空（首次初始化），此时 IP 不可用会退化为
	// 空指纹，仍然按同一个来源计数，不会绕过。
	if (await isWriteRateLimited(request, env, ROUTE_GENERATE_HASH, '')) {
		auditLog('rate_limited', { route: ROUTE_GENERATE_HASH, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 600);
	}

	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;
	const providedToken = String(body?.token ?? body?.old_token ?? '');
	const hasBootstrap = hasAdminBootstrap(request, env);

	// Turnstile 只拦「无 token」调用：首次初始化，以及 token 过期后的无鉴权重置。
	// 带有效 token 的轮换本身已经完成鉴权；带引导密钥的管理脚本也直接放行。
	if (!providedToken && !hasBootstrap) {
		const clientIp = getClientIp(request);
		if (!(await verifyTurnstile(body, env, clientIp))) {
			auditLog('turnstile_failed', { route: ROUTE_GENERATE_HASH, ip: clientIp });
			return jsonResponse({ error: 'Human verification failed' }, 403);
		}
	}

	const [adminEmail, resendApiKey, resendFrom] = await Promise.all([
		env.DESC_DATA.get('admin_email'),
		getResendApiKey(env),
		env.DESC_DATA.get('resend_from'),
	]);

	if (!adminEmail) {
		return jsonResponse({ error: 'Admin email is not configured in KV' }, 500);
	}
	if (!resendApiKey) {
		return jsonResponse({ error: 'Resend API Key is not configured' }, 500);
	}
	if (!resendFrom) {
		return jsonResponse({ error: 'Resend sender address is not configured in KV' }, 500);
	}

	const [currentTokenHash, currentTokenTime, rotateDays, initialized] = await Promise.all([
		getStoredTokenHash(env),
		env.DESC_DATA.get('token_replace_time'),
		getRotateDays(env),
		env.DESC_DATA.get(TOKEN_INITIALIZED_KEY),
	]);

	if (isTokenChangeRateLimited(currentTokenTime)) {
		return rateLimitedResponse('Token change is rate limited, please try again in 10 minutes', 600);
	}

	if (!currentTokenHash) {
		// 正常情况下 token_hash 只会在首次初始化时缺失。若已完成初始化却读不到 hash，
		// 说明 KV 数据被删/丢失 —— 此时绝不能无鉴权发新 token，否则「删掉 hash」本身
		// 就成了一条拿到管理员权限的捷径。只能由维护者重置 KV 后重新初始化。
		if (initialized) {
			auditLog('token_rotate_denied', { reason: 'token_hash_missing', ip: getClientIp(request) });
			void notifyCritical(env, 'token_hash_missing', { ip: getClientIp(request) });
			return jsonResponse({
				error: 'token_hash is missing but this service is already initialized; refusing to issue a new token without authorization',
			}, 403);
		}
		// 首次初始化必须出示引导密钥，防止 KV 被清空/新建 namespace 时被抢注第一个 token。
		if (!hasBootstrap) {
			auditLog('token_bootstrap_denied', { reason: 'missing_secret', ip: getClientIp(request) });
			return jsonResponse({ error: 'First-time token issuance requires the bootstrap secret' }, 403);
		}
		auditLog('token_initialized', { ip: getClientIp(request) });
	} else if (isTokenStillActive(currentTokenTime, rotateDays)) {
		if (!providedToken) {
			return jsonResponse({ error: 'Current token is still valid, provide the old token to rotate' }, 403);
		}
		if (!(await isTokenValid(providedToken, currentTokenHash))) {
			auditLog('token_rotate_denied', { reason: 'invalid_old_token', ip: getClientIp(request) });
			return jsonResponse({ error: 'Old token verification failed' }, 403);
		}
	}

	const token = generateSecureToken();

	// 先发信、再落库：邮件发送失败时旧 token 仍然有效，不会把管理员锁在门外
	const emailSent = await sendResetTokenEmail(adminEmail, token, resendApiKey, resendFrom);
	if (!emailSent.ok) {
		const details = await safeReadResponseBody(emailSent);
		return jsonResponse({ error: 'Failed to send email', details }, 502);
	}

	const tokenHash = await sha256Hex(token);
	// 新 token 直接覆盖旧值，旧 token 随即失效（可重用 token 仅在轮换后失效）
	await Promise.all([
		env.DESC_DATA.put('token_hash', tokenHash),
		env.DESC_DATA.put('token_replace_time', new Date().toISOString()),
		env.DESC_DATA.put(TOKEN_INITIALIZED_KEY, '1'),
	]);

	auditLog('token_rotated', { ip: getClientIp(request) });
	return jsonResponse({ success: true, message: 'Reset hash generated and sent to the admin email' });
}

async function handleChangeAdminEmail(request: Request, env: Env): Promise<Response> {
	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;

	const token = String(body.token ?? '');
	const newAdminEmail = String(body.new_admin_email ?? '');
	const code = String(body.code ?? '');

	if (!token || !newAdminEmail || !code) {
		return jsonResponse({ error: 'token, new_admin_email and code are required' }, 400);
	}
	if (!validateEmail(newAdminEmail)) {
		return jsonResponse({ error: 'new_admin_email is not a valid email' }, 400);
	}

	const tokenHash = await getStoredTokenHash(env);
	if (!tokenHash) {
		return jsonResponse({ error: 'No valid token has been generated' }, 403);
	}
	if (!(await isTokenValid(token, tokenHash))) {
		auditLog('unauthorized_write', { route: ROUTE_CHANGE_ADMIN_EMAIL, reason: 'invalid_token', ip: getClientIp(request) });
		return jsonResponse({ error: 'Token verification failed' }, 403);
	}

	// 限流放在验证码校验之前，同时防止对验证码的暴力枚举
	if (await isWriteRateLimited(request, env, ROUTE_CHANGE_ADMIN_EMAIL, token)) {
		auditLog('rate_limited', { route: ROUTE_CHANGE_ADMIN_EMAIL, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 60);
	}

	// 失败计数按 token 指纹（不含明文 token）锁定：换 IP 也无法绕过同一个 token 的 10 分钟窗口
	const fingerprint = await tokenFingerprint(token);
	if (await isAdminCodeFailureLocked(env, fingerprint)) {
		auditLog('admin_change_denied', { reason: 'code_failure_locked', ip: getClientIp(request) });
		return rateLimitedResponse('Too many invalid verification codes, please try again later', 600);
	}

	const [storedCodeHash, storedCodeTime] = await Promise.all([
		env.DESC_DATA.get('admin_email_change_code'),
		env.DESC_DATA.get('admin_email_change_code_time'),
	]);
	if (!(await isAdminChangeCodeValid(storedCodeHash, storedCodeTime, code))) {
		await recordAdminCodeFailure(env, fingerprint);
		auditLog('admin_change_denied', { reason: 'invalid_code', ip: getClientIp(request) });
		return jsonResponse({ error: 'Verification code is invalid or expired' }, 403);
	}

	// 验证码使用后立即清除，防止重复使用；同时清除失败计数，避免影响管理员下次正常操作
	await Promise.all([
		env.DESC_DATA.put('admin_email', newAdminEmail),
		env.DESC_DATA.delete('admin_email_change_code'),
		env.DESC_DATA.delete('admin_email_change_code_time'),
		clearAdminCodeFailures(env, fingerprint),
	]);

	auditLog('admin_email_changed', { newEmail: newAdminEmail, ip: getClientIp(request) });
	return jsonResponse({ success: true, message: 'Admin email updated' });
}

// 向当前管理员邮箱发送验证码，用于后续变更邮箱
async function handleSendAdminChangeCode(request: Request, env: Env): Promise<Response> {
	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;

	const token = String(body.token ?? '');
	if (!token) {
		return jsonResponse({ error: 'token is required' }, 400);
	}

	const tokenHash = await getStoredTokenHash(env);
	if (!tokenHash) {
		return jsonResponse({ error: 'No valid token has been generated' }, 403);
	}
	if (!(await isTokenValid(token, tokenHash))) {
		auditLog('unauthorized_write', { route: ROUTE_SEND_ADMIN_CHANGE_CODE, reason: 'invalid_token', ip: getClientIp(request) });
		return jsonResponse({ error: 'Token verification failed' }, 403);
	}

	// 鉴权之后再做 per-IP 限流：该接口会真实发信，必须同时挡住凭证持有者的高频调用。
	if (await isWriteRateLimited(request, env, ROUTE_SEND_ADMIN_CHANGE_CODE, token)) {
		auditLog('rate_limited', { route: ROUTE_SEND_ADMIN_CHANGE_CODE, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 60);
	}

	const [adminEmail, resendApiKey, resendFrom, lastCodeTime] = await Promise.all([
		env.DESC_DATA.get('admin_email'),
		getResendApiKey(env),
		env.DESC_DATA.get('resend_from'),
		env.DESC_DATA.get('admin_email_change_code_time'),
	]);
	if (!adminEmail || !resendApiKey || !resendFrom) {
		return jsonResponse({ error: 'Admin email or mail configuration is not configured in KV' }, 500);
	}

	if (isAdminChangeCodeRateLimited(lastCodeTime)) {
		auditLog('rate_limited', { route: ROUTE_SEND_ADMIN_CHANGE_CODE, ip: getClientIp(request) });
		return rateLimitedResponse('Verification code sent too frequently, please try again in 1 minute', 60);
	}

	const code = generateVerificationCode();
	// KV 只存哈希，明文只通过邮件发给管理员；避免 KV 泄漏直接拿到验证码。
	const codeHash = await sha256Hex(code);
	await Promise.all([
		env.DESC_DATA.put('admin_email_change_code', codeHash),
		env.DESC_DATA.put('admin_email_change_code_time', new Date().toISOString()),
	]);

	const emailSent = await sendAdminChangeCodeEmail(adminEmail, code, resendApiKey, resendFrom);
	if (!emailSent.ok) {
		const details = await safeReadResponseBody(emailSent);
		return jsonResponse({ error: 'Failed to send email', details }, 502);
	}

	auditLog('admin_code_sent', { to: adminEmail, ip: getClientIp(request) });
	return jsonResponse({ success: true, message: 'Verification code sent to the current admin email' });
}

async function handleChangeFromEmail(request: Request, env: Env): Promise<Response> {
	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;

	const token = String(body.token ?? '');
	const newFromEmail = String(body.new_from_email ?? '');

	if (!token || !newFromEmail) {
		return jsonResponse({ error: 'token and new_from_email are required' }, 400);
	}
	if (!validateEmail(newFromEmail)) {
		return jsonResponse({ error: 'new_from_email is not a valid email' }, 400);
	}

	const tokenHash = await getStoredTokenHash(env);
	if (!tokenHash) {
		return jsonResponse({ error: 'No valid token has been generated' }, 403);
	}
	if (!(await isTokenValid(token, tokenHash))) {
		auditLog('unauthorized_write', { route: ROUTE_CHANGE_FROM_EMAIL, reason: 'invalid_token', ip: getClientIp(request) });
		return jsonResponse({ error: 'Token verification failed' }, 403);
	}

	if (await isWriteRateLimited(request, env, ROUTE_CHANGE_FROM_EMAIL, token)) {
		auditLog('rate_limited', { route: ROUTE_CHANGE_FROM_EMAIL, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 60);
	}

	// 可重用 token：更新后保持有效，直到下次轮换
	await env.DESC_DATA.put('resend_from', newFromEmail);

	auditLog('from_email_changed', { newFrom: newFromEmail, ip: getClientIp(request) });
	return jsonResponse({ success: true, message: 'Sender email updated' });
}

// Upload handlers: expect JSON body { token, type, payload }
async function handleUpload(request: Request, env: Env, url: URL): Promise<Response> {
	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;

	const token = String(body.token ?? '');
	const kind = String(body.type ?? url.searchParams.get('type') ?? '').toLowerCase();
	const payload = body.payload;

	if (!token || !kind || payload === undefined) {
		return jsonResponse({ error: 'token, type and payload are required' }, 400);
	}
	if (!isValidKind(kind)) {
		return jsonResponse({ error: 'type must be one of item, buff or actor' }, 400);
	}

	// 数据唯一标识固定为 type + "_map"
	const data = dataIdForKind(kind);

	const tokenHash = await getStoredTokenHash(env);
	if (!tokenHash) {
		return jsonResponse({ error: 'No valid token has been generated' }, 403);
	}
	if (!(await isTokenValid(token, tokenHash))) {
		auditLog('unauthorized_write', { route: ROUTE_UPLOAD_ID, reason: 'invalid_token', ip: getClientIp(request) });
		return jsonResponse({ error: 'Token verification failed' }, 403);
	}

	if (await isWriteRateLimited(request, env, ROUTE_UPLOAD_ID, token)) {
		auditLog('rate_limited', { route: ROUTE_UPLOAD_ID, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 60);
	}

	let minified: string;
	try {
		minified = JSON.stringify(payload);
	} catch {
		return jsonResponse({ error: 'payload must be a valid JSON-serializable object' }, 400);
	}

	// 限制 payload 大小（8MB），防止滥用并避免超出 KV 单值限制
	const payloadBytes = encoder.encode(minified).byteLength;
	if (payloadBytes > PAYLOAD_MAX_BYTES) {
		auditLog('upload_rejected', { kind, data, reason: 'payload_too_large', bytes: payloadBytes, ip: getClientIp(request) });
		return jsonResponse({ error: 'payload exceeds the 8MB size limit' }, 413);
	}

	const version = await saveDataVersion(env, kind, data, minified);
	await env.DESC_DATA.put(`data:${kind}:${data}`, minified);
	auditLog('upload', { kind, data, bytes: payloadBytes, version, ip: getClientIp(request) });

	// 主动清掉该 type 的边缘缓存：KV 无法主动 purge，但 Cache API 可以，
	// 这样上传后新内容立即可见，不必等 Cache-Control 的 5 分钟窗口过期。
	await deleteDownloadCache(request, kind);

	// 可重用 token：上传后保持有效，可继续使用
	return jsonResponse({ success: true, version, message: `${kind} ${data} saved` });
}

// 受 token 保护的回滚：把某个历史快照恢复成当前值。
async function handleRollback(request: Request, env: Env, url: URL): Promise<Response> {
	const bodyResult = await parseJsonBody(request);
	if (!bodyResult.ok) {
		return bodyErrorResponse(bodyResult);
	}
	const body = bodyResult.body;
	const token = String(body.token ?? '');
	const kind = String(body.type ?? url.searchParams.get('type') ?? '').toLowerCase();
	const version = String(body.version ?? '');

	if (!token || !kind || !version) {
		return jsonResponse({ error: 'token, type and version are required' }, 400);
	}
	if (!isValidKind(kind)) {
		return jsonResponse({ error: 'type must be one of item, buff or actor' }, 400);
	}
	if (!isValidDataVersion(version)) {
		return jsonResponse({ error: 'version must be the timestamp id returned by upload' }, 400);
	}

	const tokenHash = await getStoredTokenHash(env);
	if (!tokenHash) {
		return jsonResponse({ error: 'No valid token has been generated' }, 403);
	}
	if (!(await isTokenValid(token, tokenHash))) {
		auditLog('unauthorized_write', { route: ROUTE_ROLLBACK_ID, reason: 'invalid_token', ip: getClientIp(request) });
		return jsonResponse({ error: 'Token verification failed' }, 403);
	}
	if (await isWriteRateLimited(request, env, ROUTE_ROLLBACK_ID, token)) {
		auditLog('rate_limited', { route: ROUTE_ROLLBACK_ID, ip: getClientIp(request) });
		return rateLimitedResponse('Too many requests, please try again later', 60);
	}

	const data = dataIdForKind(kind);
	const snapshot = await env.DESC_DATA.get(dataVersionKey(kind, data, version));
	if (snapshot === null) {
		return jsonResponse({ error: `version ${version} not found for ${kind}` }, 404);
	}

	await env.DESC_DATA.put(`data:${kind}:${data}`, snapshot);
	await deleteDownloadCache(request, kind);
	auditLog('data_rollback', { kind, data, version, ip: getClientIp(request) });
	return jsonResponse({ success: true, version, message: `${kind} ${data} rolled back to ${version}` });
}

async function handleDownload(request: Request, env: Env, url: URL): Promise<Response> {
	const kind = String(url.searchParams.get('type') ?? '').toLowerCase();

	if (!kind) {
		return jsonResponse({ error: 'type query parameter is required' }, 400);
	}
	if (!isValidKind(kind)) {
		return jsonResponse({ error: 'type must be one of item, buff or actor' }, 400);
	}

	// 数据唯一标识固定为 type + "_map"
	const data = dataIdForKind(kind);

	// 边缘缓存：同一 URL 的重复拉取直接由 Cache API 命中，不再读 KV、不再进 Worker 计费。
	// 条件请求（If-None-Match）绕过缓存：ETag 必须基于当前 KV 内容实时计算，
	// 否则上传后缓存未刷新时会把旧 ETag 当成新内容的校验值，误答 304。
	const isConditional = request.headers.has('if-none-match');
	const cache = caches.default;
	const cacheKey = downloadCacheKey(request, kind);
	if (!isConditional) {
		const cached = await cache.match(cacheKey);
		if (cached) {
			return cached;
		}
	}

	const stored = await env.DESC_DATA.get(`data:${kind}:${data}`);
	if (!stored) {
		return jsonResponse({ error: `${kind} ${data} not found` }, 404);
	}

	// 内容寻址 ETag：上传新内容后哈希变化，客户端条件请求可拿到 304 省掉整包传输。
	// 扩展侧已有 10 天本地缓存，这里的 Cache-Control 主要让 Cloudflare 边缘和浏览器
	// 挡住重复拉取；KV 无法主动 purge，所以用较短的 max-age 控制数据陈旧窗口。
	const etag = `"${(await sha256Hex(stored)).slice(0, 32)}"`;
	if (isConditional && request.headers.get('if-none-match') === etag) {
		return new Response(null, {
			status: 304,
			headers: { ETag: etag, 'Cache-Control': DOWNLOAD_CACHE_CONTROL },
		});
	}

	const response = new Response(stored, {
		status: 200,
		headers: {
			'Content-Type': 'application/json;charset=utf-8',
			'Cache-Control': DOWNLOAD_CACHE_CONTROL,
			ETag: etag,
		},
	});

	// 只缓存完整响应；用 clone 写缓存，原响应体留给本次返回
	if (!isConditional && stored) {
		await cache.put(cacheKey, response.clone());
	}
	return response;
}

// 下载接口的缓存键：只按 type 区分，与 handleDownload 构造的 cacheKey 保持一致
function downloadCacheKey(request: Request, kind: Kind): Request {
	const url = new URL('/api/download', request.url);
	url.searchParams.set('type', kind);
	return new Request(url.toString(), { method: 'GET' });
}

async function deleteDownloadCache(request: Request, kind: Kind): Promise<void> {
	await caches.default.delete(downloadCacheKey(request, kind));
}

function isValidKind(kind: string): kind is Kind {
	return kind === 'item' || kind === 'buff' || kind === 'actor';
}

// 上传数据的唯一标识：type + "_map"（每种类型对应一个键）
function dataIdForKind(kind: Kind): string {
	return `${kind}_map`;
}

// 历史快照键：data:{type}:{type}_map:version:{13 位时间戳}-{8 位随机 hex}
function dataVersionKey(kind: Kind, data: string, version: string): string {
	return `data:${kind}:${data}:version:${version}`;
}

function isValidDataVersion(version: string): boolean {
	return /^\d{13}-[0-9a-f]{8}$/.test(version);
}

// 保存本次上传的快照并只保留最近 MAX_DATA_VERSIONS 份。
// list 失败时不阻断上传：版本化是增强，主数据写入必须成功。
async function saveDataVersion(env: Env, kind: Kind, data: string, minified: string): Promise<string> {
	const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0');
	const version = `${Date.now()}-${random}`;
	const prefix = `data:${kind}:${data}:version:`;
	try {
		await env.DESC_DATA.put(dataVersionKey(kind, data, version), minified);
		const listed = await env.DESC_DATA.list({ prefix });
		const keys = listed.keys.map((item) => item.name).sort().reverse();
		for (const stale of keys.slice(MAX_DATA_VERSIONS)) {
			await env.DESC_DATA.delete(stale);
		}
	} catch {
		// 忽略快照失败，不影响当前值上传
	}
	return version;
}


/* 时间工具 */


function parseTimestamp(value: string | null): number | null {
	if (!value) {
		return null;
	}
	const ts = Date.parse(value);
	return Number.isNaN(ts) ? null : ts;
}

function isWithinWindow(value: string | null, windowMs: number): boolean {
	const ts = parseTimestamp(value);
	return ts !== null && Date.now() - ts < windowMs;
}

function isTokenStillActive(lastTime: string | null, rotateDays: number): boolean {
	const ts = parseTimestamp(lastTime);
	if (ts === null) {
		return false;
	}
	return Date.now() - ts < rotateDays * 24 * 60 * 60 * 1000;
}

function isTokenChangeRateLimited(lastTime: string | null): boolean {
	return isWithinWindow(lastTime, TOKEN_CHANGE_RATE_LIMIT_MS);
}

function isAdminChangeCodeRateLimited(lastCodeTime: string | null): boolean {
	return isWithinWindow(lastCodeTime, ADMIN_CHANGE_CODE_RATE_LIMIT_MS);
}

async function isAdminChangeCodeValid(storedCodeHash: string | null, storedTime: string | null, providedCode: string): Promise<boolean> {
	if (!storedCodeHash || !storedTime) {
		return false;
	}
	const ts = parseTimestamp(storedTime);
	if (ts === null || Date.now() - ts > ADMIN_CHANGE_CODE_TTL_MS) {
		return false;
	}
	const computed = await sha256Hex(providedCode);
	return constantTimeEqual(computed, storedCodeHash);
}

async function getRotateDays(env: Env): Promise<number> {
	const raw = await env.DESC_DATA.get('token_rotate_days');
	const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);
	if (Number.isNaN(parsed)) {
		return DEFAULT_TOKEN_ROTATE_DAYS;
	}
	return Math.max(MIN_TOKEN_ROTATE_DAYS, parsed);
}


/* 请求处理 */


type JsonBodyResult = { ok: true; body: any } | { ok: false; tooLarge: boolean };

// 解析 JSON 请求体，并显式限制请求体大小（返回区分“过大”与“无效”）
async function parseJsonBody(request: Request): Promise<JsonBodyResult> {
	// 先看 Content-Length，能提前拒绝时就不读 body
	const declared = Number(request.headers.get('content-length') ?? '');
	if (Number.isFinite(declared) && declared > REQUEST_BODY_MAX_BYTES) {
		return { ok: false, tooLarge: true };
	}

	let text: string;
	try {
		text = await request.text();
	} catch {
		return { ok: false, tooLarge: false };
	}

	if (encoder.encode(text).byteLength > REQUEST_BODY_MAX_BYTES) {
		return { ok: false, tooLarge: true };
	}

	try {
		return { ok: true, body: JSON.parse(text) };
	} catch {
		return { ok: false, tooLarge: false };
	}
}

// 仅当 bodyResult.ok 为 false 时调用（防御：ok 时也返回 400）
function bodyErrorResponse(result: JsonBodyResult): Response {
	if (result.ok) {
		return jsonResponse({ error: 'Invalid JSON request body' }, 400);
	}
	return result.tooLarge
		? jsonResponse({ error: 'Request body exceeds the size limit' }, 413)
		: jsonResponse({ error: 'Invalid JSON request body' }, 400);
}

function getClientIp(request: Request): string | null {
	const cfIp = request.headers.get('CF-Connecting-IP');
	if (cfIp) {
		return cfIp;
	}
	const xForwardedFor = request.headers.get('x-forwarded-for');
	if (xForwardedFor) {
		const first = xForwardedFor.split(',')[0].trim();
		if (first) {
			return first;
		}
	}
	return null;
}

/**
 * 写接口滑动窗口限流：优先用 Durable Object 做原子计数，未绑定或 DO 故障时回退 KV。
 */
async function isWriteRateLimited(request: Request, env: Env, route: string, token: string): Promise<boolean> {
	const rule = WRITE_RATE_LIMITS[route];
	if (!rule) {
		return false;
	}

	const clientIp = getClientIp(request);
	const clientKey = clientIp
		? `ip:${clientIp}`
		: `token:${(await sha256Hex(token)).slice(0, 32)}`;
	const key = `ratelimit:${route}:${clientKey}`;

	if (env.RATE_LIMITER) {
		try {
			const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName('global'));
			const response = await stub.fetch('https://rate-limiter.internal/check', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ key, windowMs: rule.windowMs, max: rule.max }),
			});
			if (response.ok) {
				const result = (await response.json()) as { limited?: boolean };
				return result.limited === true;
			}
		} catch {
			// DO 不可用时回退到 KV，避免限流组件本身成为单点故障
		}
	}
	return isWriteRateLimitedKV(env, key, rule);
}

/**
 * KV 兜底限流（尽力而为）：读-改-写不是原子操作，KV 也是最终一致，
 * 多个 isolate / POP 并发时计数会互相覆盖，只能挡住误操作和低成本重试。
 */
async function isWriteRateLimitedKV(
	env: Env,
	key: string,
	rule: RateLimitRule,
): Promise<boolean> {
	const now = Date.now();
	let count = 0;
	let windowStart = now;

	const raw = await env.DESC_DATA.get(key);
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as { count?: number; start?: number };
			if (typeof parsed.count === 'number' && typeof parsed.start === 'number') {
				count = parsed.count;
				windowStart = parsed.start;
			}
		} catch {
			// 忽略损坏的记录，按新窗口处理
		}
	}

	if (now - windowStart >= rule.windowMs) {
		count = 0;
		windowStart = now;
	}

	if (count >= rule.max) {
		return true;
	}

	await env.DESC_DATA.put(key, JSON.stringify({ count: count + 1, start: windowStart }), {
		// 窗口过期后自动清理，避免限流键无限累积
		expirationTtl: Math.ceil(rule.windowMs / 1000) + 60,
	});
	return false;
}


/* 加解密工具*/


function validateEmail(email: string): boolean {
	return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

// 恒定时间字符串比较：遍历两者较长的那个长度，长度差异也计入 diff。
// 不做「长度不等立即返回」，避免通过响应耗时泄漏密钥长度。
function constantTimeEqual(a: string, b: string): boolean {
	const aBytes = encoder.encode(a);
	const bBytes = encoder.encode(b);
	const length = Math.max(aBytes.length, bBytes.length);
	let diff = aBytes.length ^ bBytes.length;
	for (let i = 0; i < length; i++) {
		// 越界按 0 处理，保证循环次数只取决于较长的输入
		diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
	}
	return diff === 0;
}

async function getStoredTokenHash(env: Env): Promise<string | null> {
	return await env.DESC_DATA.get('token_hash');
}

async function isTokenValid(token: string, tokenHash: string): Promise<boolean> {
	const computed = await sha256Hex(token);
	return constantTimeEqual(computed, tokenHash);
}

// 引导密钥同时承担「首次初始化凭证」和「管理脚本免 Turnstile 通道」两个角色。
function hasAdminBootstrap(request: Request, env: Env): boolean {
	const provided = request.headers.get(BOOTSTRAP_HEADER) ?? '';
	const expected = env.INIT_BOOTSTRAP_SECRET;
	if (!expected || !provided) {
		return false;
	}
	return constantTimeEqual(provided, expected);
}

// 无 token 调用才需要过 Turnstile；未配置 secret 时直接失败（fail closed）。
async function verifyTurnstile(body: any, env: Env, clientIp: string | null): Promise<boolean> {
	const secret = env.TURNSTILE_SECRET_KEY;
	if (!secret) {
		return false;
	}
	const response = String(body?.cf_turnstile_response ?? body?.turnstile_token ?? '');
	if (!response) {
		return false;
	}
	try {
		const verification = await fetch(TURNSTILE_SITEVERIFY_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ secret, response, ...(clientIp ? { remoteip: clientIp } : {}) }),
		});
		if (!verification.ok) {
			return false;
		}
		const result = (await verification.json()) as { success?: boolean };
		return result.success === true;
	} catch {
		return false;
	}
}

function tokenFingerprint(token: string): Promise<string> {
	return sha256Hex(token).then((hash) => hash.slice(0, 32));
}

async function isAdminCodeFailureLocked(env: Env, fingerprint: string): Promise<boolean> {
	const raw = await env.DESC_DATA.get(`admin_code_fail:${fingerprint}`);
	if (!raw) {
		return false;
	}
	try {
		const parsed = JSON.parse(raw) as { count?: number; start?: number };
		if (typeof parsed.count !== 'number' || typeof parsed.start !== 'number') {
			return false;
		}
		if (Date.now() - parsed.start >= ADMIN_CODE_FAILURE_WINDOW_MS) {
			return false;
		}
		return parsed.count >= ADMIN_CODE_FAILURE_LIMIT;
	} catch {
		return false;
	}
}

async function recordAdminCodeFailure(env: Env, fingerprint: string): Promise<void> {
	const key = `admin_code_fail:${fingerprint}`;
	const now = Date.now();
	let count = 0;
	let start = now;
	const raw = await env.DESC_DATA.get(key);
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as { count?: number; start?: number };
			if (typeof parsed.count === 'number' && typeof parsed.start === 'number') {
				count = parsed.count;
				start = parsed.start;
			}
		} catch {
			// 损坏记录按新窗口处理
		}
	}
	if (now - start >= ADMIN_CODE_FAILURE_WINDOW_MS) {
		count = 0;
		start = now;
	}
	await env.DESC_DATA.put(key, JSON.stringify({ count: count + 1, start }), {
		expirationTtl: Math.ceil(ADMIN_CODE_FAILURE_WINDOW_MS / 1000) + 60,
	});
}

async function clearAdminCodeFailures(env: Env, fingerprint: string): Promise<void> {
	await env.DESC_DATA.delete(`admin_code_fail:${fingerprint}`);
}

function generateSecureToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return Array.from(bytes)
		.map((value) => value.toString(16).padStart(2, '0'))
		.join('');
}

// 拒绝采样消除取模偏差，保证 8 位验证码均匀分布
function generateVerificationCode(): string {
	const range = 0x1_0000_0000; // 2^32
	const limit = Math.floor(range / 100_000_000) * 100_000_000;
	const buf = new Uint32Array(1);
	let value: number;
	do {
		crypto.getRandomValues(buf);
		value = buf[0];
	} while (value >= limit);
	return String(value % 100_000_000).padStart(8, '0');
}

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}


/* 邮件 */


async function sendResetTokenEmail(adminEmail: string, token: string, resendApiKey: string, resendFrom: string): Promise<Response> {
	return fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${resendApiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			from: resendFrom,
			to: adminEmail,
			subject: '令牌更换哈希已生成',
			text: `您的令牌更换验证码为：${token}\n请妥善保存并在需要更换令牌时使用。`,
			html: `<p>您的令牌更换验证码为：<strong>${token}</strong></p><p>请妥善保存并在需要更换令牌时使用。</p>`,
		}),
	});
}

async function sendAdminChangeCodeEmail(adminEmail: string, code: string, resendApiKey: string, resendFrom: string): Promise<Response> {
	return fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${resendApiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			from: resendFrom,
			to: adminEmail,
			subject: '管理员邮箱变更验证码',
			text: `您的管理员邮箱变更验证码为：${code}\n验证码 10 分钟内有效，请勿泄露给他人。`,
			html: `<p>您的管理员邮箱变更验证码为：<strong>${code}</strong></p><p>验证码 10 分钟内有效，请勿泄露给他人。</p>`,
		}),
	});
}

async function safeReadResponseBody(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return 'Unable to read response body';
	}
}


/* 响应与 CORS */


function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json;charset=utf-8' },
	});
}

// 限流响应统一带 Retry-After，告诉客户端/代理何时可以重试，降低重试风暴
function rateLimitedResponse(message: string, retryAfterSeconds: number): Response {
	const response = jsonResponse({ error: message }, 429);
	response.headers.set('Retry-After', String(retryAfterSeconds));
	return response;
}

// 模块级缓存：同一 isolate + 同一 KV 绑定内避免每个请求都读一次 KV。
// 按 KV 绑定对象取键（而非全局单值），避免不同环境/不同命名空间的配置互相串用。
let corsOriginCache = new WeakMap<KVNamespace, { origin: string; expiresAt: number }>();

async function getCorsOrigin(env: Env): Promise<string> {
	// 环境变量优先级最高：配置后完全不读 KV，预检也能保持轻量。
	if (env.CORS_ORIGIN) {
		return env.CORS_ORIGIN;
	}
	const now = Date.now();
	const cached = corsOriginCache.get(env.DESC_DATA);
	if (cached && cached.expiresAt > now) {
		return cached.origin;
	}

	// 可通过 KV 键 cors_origin 配置允许的来源，默认 *
	let origin = '*';
	try {
		origin = (await env.DESC_DATA.get('cors_origin')) ?? '*';
	} catch {
		// KV 抖动时降级为通配，避免所有请求整体 5xx
	}

	corsOriginCache.set(env.DESC_DATA, { origin, expiresAt: now + CORS_CACHE_TTL_MS });
	return origin;
}

function corsHeaders(origin: string): Record<string, string> {
	return {
		'Access-Control-Allow-Origin': origin,
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		'Access-Control-Max-Age': '86400',
	};
}

// 审计日志：输出结构化 JSON，可在 Cloudflare Workers Logs / wrangler tail 中追溯写操作
function auditLog(event: string, details: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ audit: true, t: new Date().toISOString(), event, ...details }));
}

// 高信号告警：只对 5xx 和 token_hash 丢失发邮件，同一事件 1 小时内最多一封。
// 告警本身失败绝不影响主请求；通知走已有的 Resend 配置，不引入新凭证。
async function notifyCritical(env: Env, event: string, details: Record<string, unknown>): Promise<void> {
	try {
		const key = `alert_last:${event}`;
		const last = await env.DESC_DATA.get(key);
		if (last) {
			const ts = Date.parse(last);
			if (!Number.isNaN(ts) && Date.now() - ts < ALERT_COOLDOWN_MS) {
				return;
			}
		}
		const [adminEmail, resendApiKey, resendFrom] = await Promise.all([
			env.DESC_DATA.get('admin_email'),
			getResendApiKey(env),
			env.DESC_DATA.get('resend_from'),
		]);
		if (!adminEmail || !resendApiKey || !resendFrom) {
			return;
		}
		await env.DESC_DATA.put(key, new Date().toISOString(), { expirationTtl: Math.ceil(ALERT_COOLDOWN_MS / 1000) });
		await fetch('https://api.resend.com/emails', {
			method: 'POST',
			headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				from: resendFrom,
				to: adminEmail,
				subject: `[MiniWorld API] ${event}`,
				text: `${event}\n${new Date().toISOString()}\n${JSON.stringify(details)}`,
			}),
		});
	} catch {
		// 告警失败静默忽略
	}
}

// 预定处理程序：通过 cron 触发器每天运行，在满足时间间隔时轮换令牌
async function handleScheduled(env: Env): Promise<void> {
	const [rotateDays, lastRotateTime, adminEmail, resendApiKey, resendFrom] = await Promise.all([
		getRotateDays(env),
		env.DESC_DATA.get('token_replace_time'),
		env.DESC_DATA.get('admin_email'),
		getResendApiKey(env),
		env.DESC_DATA.get('resend_from'),
	]);

	const lastTs = parseTimestamp(lastRotateTime);
	const dueAt = lastTs === null ? 0 : lastTs + rotateDays * 24 * 60 * 60 * 1000;
	if (Date.now() < dueAt) {
		return;
	}

	if (!adminEmail || !resendApiKey || !resendFrom) {
		return;
	}

	const token = generateSecureToken();

	// 同样先发信：发送失败则不更新 token_replace_time，下次 cron 会重试
	const emailSent = await sendResetTokenEmail(adminEmail, token, resendApiKey, resendFrom);
	if (!emailSent.ok) {
		auditLog('token_rotate_auto_failed', { status: emailSent.status });
		return;
	}

	const tokenHash = await sha256Hex(token);
	await Promise.all([
		env.DESC_DATA.put('token_hash', tokenHash),
		env.DESC_DATA.put('token_replace_time', new Date().toISOString()),
		// 自动轮换同样算完成初始化：此后 token_hash 丢失不得再走「首次无鉴权」路径
		env.DESC_DATA.put(TOKEN_INITIALIZED_KEY, '1'),
	]);

	auditLog('token_rotated_auto', {});
}