import type {
	BoundProviderAuth,
	GoCheckModel,
	OpenCodeGoQuotaConfig,
	OpenCodeGoQuotaConfigState,
	OpenCodeGoQuotaResult,
	OpenCodeGoUsage,
	PassiveUsageUpdate,
	SelectedModel,
	SubscriptionQuotaWindow,
	UsageApiWindows,
	UsageContext,
} from "./types.ts";
import { OPENCODE_GO_DASHBOARD_URL_PREFIX, OPENCODE_GO_PROVIDER } from "./config.ts";
import { clampPercent, errorText, truncate } from "./format.ts";
import { parseResetAtSeconds, resetAfterFromAt } from "./headers.ts";
import { cancelResponseBody, fetchWithTimeout, piUsageUserAgent, readResponseText } from "./http.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import {
	checkSubscriptionProviderUsage,
	getSubscriptionAuth,
	parseQuotaWindow,
	parseSubscriptionUsageHeaders,
	QUOTA_WINDOW_KINDS,
	type QuotaWindowKind,
	type SubscriptionProviderConfig,
} from "./subscription-probe.ts";

// ───────── Constants ─────────

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";

const PREFERRED_GO_PROBE_MODEL = "deepseek-v4.1-flash";

const DOCUMENTED_GO_MODELS: GoCheckModel[] = [
	{ id: PREFERRED_GO_PROBE_MODEL, api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 1 },
	{ id: "glm-5.3-flash", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 2 },
	{ id: "minimax-m3.1-flash", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 3 },
	{ id: "qwen3.8-flash", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 4 },
	{ id: "mimo-v2.6-flash", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 5 },
	{ id: "kimi-k3.2-flash", api: "openai-completions", endpoint: "https://opencode.ai/zen/go/v1/chat/completions", costRank: 6 },
	{ id: "claude-haiku-5-5", api: "anthropic-messages", endpoint: "https://opencode.ai/zen/go/v1/messages", costRank: 7 },
];

/** Parse one OpenCode Go usage meter from `GET /inference/go/v1/usage`. */
function parseGoUsageMeter(value: unknown): SubscriptionQuotaWindow | undefined {
	const meter = jsonObject(value);
	if (!meter) return undefined;
	const percent = jsonNumber(meter.percent);
	const status = typeof meter.status === "string" ? meter.status : undefined;
	const usedPercent = percent !== undefined
		? clampPercent(percent)
		: status === "rate-limited"
			? 100
			: undefined;
	if (usedPercent === undefined) return undefined;
	const resetAt = parseResetAtSeconds(typeof meter.resetsAt === "string" ? meter.resetsAt : undefined);
	return {
		usedPercent,
		remainingPercent: clampPercent(100 - usedPercent),
		resetAt: resetAt > 0 ? resetAt : undefined,
		resetAfterSeconds: resetAfterFromAt(resetAt),
	};
}

/** Parse OpenCode Go `GET /inference/go/v1/usage` payload into generic quota windows. */
export function parseOpenCodeGoUsagePayload(payload: unknown): UsageApiWindows | undefined {
	const data = jsonObject(payload);
	const usage = jsonObject(data?.usage);
	if (!usage) return undefined;
	const windows: UsageApiWindows = {
		rolling: parseGoUsageMeter(usage.rolling),
		weekly: parseGoUsageMeter(usage.weekly),
		monthly: parseGoUsageMeter(usage.monthly),
	};
	return windows.rolling || windows.weekly || windows.monthly ? windows : undefined;
}

const OPENCODE_GO_PROVIDER_CONFIG: SubscriptionProviderConfig = {
	provider: OPENCODE_GO_PROVIDER,
	label: "OpenCode Go",
	shortLabel: "Go",
	authProviderIds: [OPENCODE_GO_PROVIDER, "opencode"],
	envKeys: ["OPENCODE_API_KEY"],
	supportedApis: ["openai-completions", "anthropic-messages"],
	preferredModelIds: [PREFERRED_GO_PROBE_MODEL],
	documentedModels: DOCUMENTED_GO_MODELS,
	quotaHeaderPrefixes: ["opencode-go", "opencode"],
	usageApi: {
		url: OPENCODE_GO_USAGE_URL,
		parse: parseOpenCodeGoUsagePayload,
	},
};

const GO_QUOTA_HEADER_PREFIXES = OPENCODE_GO_PROVIDER_CONFIG.quotaHeaderPrefixes!;

// ───────── Auth Helpers ─────────

export function getOpenCodeAuth(ctx: Pick<UsageContext, "modelRegistry">): Promise<BoundProviderAuth | undefined> {
	return getSubscriptionAuth(ctx, OPENCODE_GO_PROVIDER_CONFIG);
}

/** @deprecated Use getOpenCodeAuth() so the key remains bound to its origin. */
export async function getOpenCodeApiKey(ctx: Pick<UsageContext, "modelRegistry">): Promise<string | undefined> {
	return (await getOpenCodeAuth(ctx))?.apiKey;
}

// ───────── Dashboard Quota Parsing ─────────

export function parseOpenCodeGoUsageWindow(html: string, key: QuotaWindowKind): SubscriptionQuotaWindow | undefined {
	const objectMatch = new RegExp(`${key}Usage:\\$R\\[\\d+\\]=\\{([^}]*)\\}`).exec(html);
	const body = objectMatch?.[1];
	if (!body) return undefined;

	const usageMatch = /usagePercent:(\d+(?:\.\d+)?)/.exec(body);
	if (!usageMatch) return undefined;

	const usedPercent = clampPercent(Number(usageMatch[1]));
	const resetMatch = /resetInSec:(\d+(?:\.\d+)?)/.exec(body);
	const resetAfterSeconds = resetMatch ? Math.max(0, Math.round(Number(resetMatch[1]))) : 0;
	return {
		usedPercent,
		remainingPercent: clampPercent(100 - usedPercent),
		resetAfterSeconds,
		resetAt: resetAfterSeconds > 0 ? Math.round(Date.now() / 1000) + resetAfterSeconds : undefined,
	};
}

export function parseOpenCodeGoDashboardUsage(html: string): Omit<OpenCodeGoQuotaResult, "configured" | "source"> {
	const rolling = parseOpenCodeGoUsageWindow(html, "rolling");
	const weekly = parseOpenCodeGoUsageWindow(html, "weekly");
	const monthly = parseOpenCodeGoUsageWindow(html, "monthly");
	if (!rolling && !weekly && !monthly) {
		const snippet = truncate(html, 300).replace(/\s+/g, " ");
		return {
			error: `OpenCode Go dashboard structure not recognized. HTML: ${snippet}`,
		};
	}

	return { rolling, weekly, monthly };
}

// ───────── Passive Header Parsing ─────────

/** True when any quota window has usage data. */
export function hasGoQuotaData(
	usage: Pick<OpenCodeGoQuotaResult, QuotaWindowKind> | undefined,
): boolean {
	return QUOTA_WINDOW_KINDS.some((window) => usage?.[window]?.usedPercent !== undefined);
}

/** True when every quota window has a displayable usage percentage. */
export function hasCompleteGoQuotaData(
	usage: Pick<OpenCodeGoQuotaResult, QuotaWindowKind> | undefined,
): boolean {
	return QUOTA_WINDOW_KINDS.every((window) => usage?.[window]?.usedPercent !== undefined);
}

export function getOpenCodeGoQuotaHeaderWindows(headers: Record<string, string>): QuotaWindowKind[] {
	return QUOTA_WINDOW_KINDS.filter((window) =>
		parseQuotaWindow(headers, GO_QUOTA_HEADER_PREFIXES, window).hasHeaders,
	);
}

export function hasOpenCodeGoQuotaHeaders(headers: Record<string, string>): boolean {
	return getOpenCodeGoQuotaHeaderWindows(headers).length > 0;
}

/** Keep an exhausted refresh limited when its quota survives a concurrent merge. */
export function reconcileOpenCodeGoRefresh(
	result: OpenCodeGoUsage,
	merged: OpenCodeGoUsage,
): OpenCodeGoUsage {
	const quotaExhausted = result.status === "rate_limited"
		&& [merged.rolling, merged.weekly, merged.monthly]
			.some((window) => window?.usedPercent !== undefined && window.usedPercent >= 100);
	return merged.status === "available" && quotaExhausted
		? { ...merged, available: false, status: "rate_limited" }
		: merged;
}

export function parseOpenCodeGoUsageHeaders(
	headers: Record<string, string>,
	status: number,
	modelId?: string,
	previous?: OpenCodeGoUsage,
): PassiveUsageUpdate<OpenCodeGoUsage> | undefined {
	const parsed = parseSubscriptionUsageHeaders(OPENCODE_GO_PROVIDER_CONFIG, headers, status, modelId, previous);
	if (!parsed) return undefined;

	// Fresh quota headers supersede any stale dashboard error.
	const hasQuotaHeaders = hasOpenCodeGoQuotaHeaders(headers);
	return {
		hasSignal: parsed.hasSignal,
		usage: { ...parsed.usage, quotaError: hasQuotaHeaders ? undefined : previous?.quotaError },
	};
}

// ───────── Dashboard Quota Fetch ─────────

async function fetchOpenCodeGoQuota(config: OpenCodeGoQuotaConfig, signal?: AbortSignal): Promise<OpenCodeGoQuotaResult> {
	const base: OpenCodeGoQuotaResult = { configured: true, source: config.source };

	try {
		const response = await fetchWithTimeout(
			`${OPENCODE_GO_DASHBOARD_URL_PREFIX}/${encodeURIComponent(config.workspaceId)}/go`,
			{
				headers: {
					"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
					"Cookie": `auth=${config.authCookie}`,
					"User-Agent": piUsageUserAgent(),
				},
			},
			signal,
		);

		if (!response.ok) {
			await cancelResponseBody(response);
			return { ...base, error: `OpenCode Go quota dashboard returned HTTP ${response.status}` };
		}

		return { ...base, ...parseOpenCodeGoDashboardUsage(await readResponseText(response, signal)) };
	} catch (e: unknown) {
		return { ...base, error: errorText(e) };
	}
}

async function checkOpenCodeGoQuota(configState: OpenCodeGoQuotaConfigState, signal?: AbortSignal): Promise<OpenCodeGoQuotaResult> {
	if (configState.error) return { configured: false, error: configState.error };
	if (!configState.config) return { configured: false };
	return fetchOpenCodeGoQuota(configState.config, signal);
}

// ───────── Public API ─────────

/** Provider identity fields for usages built outside the generic probe. */
function goIdentity(): Pick<OpenCodeGoUsage, "provider" | "label" | "shortLabel"> {
	const { provider, label, shortLabel } = OPENCODE_GO_PROVIDER_CONFIG;
	return { provider, label, shortLabel };
}

/** Defined dashboard quota fields; never clobbers probe results with undefined. */
function quotaFields(quota: OpenCodeGoQuotaResult): Partial<OpenCodeGoUsage> {
	const fields: Partial<OpenCodeGoUsage> = {};
	if (quota.source !== undefined) fields.quotaSource = quota.source;
	if (quota.rolling) fields.rolling = quota.rolling;
	if (quota.weekly) fields.weekly = quota.weekly;
	if (quota.monthly) fields.monthly = quota.monthly;
	return fields;
}

export async function checkOpenCodeGoUsage(
	ctx: Pick<UsageContext, "modelRegistry">,
	auth: BoundProviderAuth | undefined,
	configState: OpenCodeGoQuotaConfigState,
	signal?: AbortSignal,
	preferredModel?: SelectedModel,
): Promise<OpenCodeGoUsage> {
	const quota = await checkOpenCodeGoQuota(configState, signal);

	// Dashboard quota is authoritative; skip the model probe when it is available.
	if (hasGoQuotaData(quota)) {
		const exhausted = [quota.rolling, quota.weekly, quota.monthly]
			.some((window) => window?.usedPercent !== undefined && window.usedPercent >= 100);
		return {
			...goIdentity(),
			available: !exhausted,
			status: exhausted ? "rate_limited" : "available",
			...quotaFields(quota),
		};
	}

	if (signal?.aborted) {
		return { ...goIdentity(), available: false, status: "error", error: "OpenCode Go check aborted" };
	}

	const modelCheck = await checkSubscriptionProviderUsage(ctx, OPENCODE_GO_PROVIDER_CONFIG, auth, signal, preferredModel);
	return { ...modelCheck, ...quotaFields(quota), quotaError: quota.error };
}
