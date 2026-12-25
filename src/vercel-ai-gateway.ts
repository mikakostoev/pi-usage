import { resolveBoundProviderAuth } from "./auth.ts";
import { runIsolatedTask } from "./concurrent.ts";
import { CHECK_TIMEOUT_MS } from "./config.ts";
import { fetchSameOriginWithTimeout, cancelResponseBody, piUsageUserAgent, readResponseJson } from "./http.ts";
import { mergeRequestHeaders, parseResetAtSeconds } from "./headers.ts";
import { errorText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import type { BoundProviderAuth, UsageContext, VercelAiGatewayTokenPass, VercelAiGatewayTokenPassWindow, VercelAiGatewayUsage } from "./types.ts";

export const VERCEL_AI_GATEWAY_PROVIDER = "vercel-ai-gateway";
export const VERCEL_AI_GATEWAY_CREDITS_URL = "https://ai-gateway.vercel.sh/v1/credits";

export function getVercelAiGatewayAuth(ctx: UsageContext): Promise<BoundProviderAuth | undefined> {
	return resolveBoundProviderAuth(ctx, VERCEL_AI_GATEWAY_PROVIDER);
}

function resetTimestamp(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const parsed = parseResetAtSeconds(value);
	return parsed > 0 ? parsed : undefined;
}

function parseTokenPassWindow(value: unknown): VercelAiGatewayTokenPassWindow | undefined {
	const root = jsonObject(value);
	if (!root) return undefined;
	const limit = jsonNumber(root.limit);
	const used = jsonNumber(root.used);
	const startedAt = resetTimestamp(root.started_at);
	const resetsAt = resetTimestamp(root.resets_at);
	if (limit === undefined && used === undefined && startedAt === undefined && resetsAt === undefined) return undefined;
	return { limit, used, startedAt, resetsAt };
}

function parseTokenPass(value: unknown): VercelAiGatewayTokenPass | undefined {
	const root = jsonObject(value);
	if (!root) return undefined;
	const granted = jsonNumber(root.granted);
	const remaining = jsonNumber(root.remaining);
	const resetsAt = resetTimestamp(root.resets_at);
	const window = parseTokenPassWindow(root.window);
	if (granted === undefined && remaining === undefined && resetsAt === undefined && !window) return undefined;
	return { granted, remaining, resetsAt, window };
}

/** Parse Vercel AI Gateway `GET /v1/credits` accounting payload. */
export function parseVercelAiGatewayCredits(payload: unknown): VercelAiGatewayUsage | undefined {
	const root = jsonObject(payload);
	if (!root) return undefined;
	const balance = jsonNumber(root.balance);
	const totalUsed = jsonNumber(root.total_used);
	const tokenPass = parseTokenPass(root.token_pass);
	if (balance === undefined && totalUsed === undefined && !tokenPass) return undefined;
	const hasBalance = balance !== undefined && balance > 0;
	const hasTokenPass = tokenPass?.remaining !== undefined && tokenPass.remaining > 0;
	return {
		balance,
		totalUsed,
		tokenPass,
		available: hasBalance || hasTokenPass ? true : (balance !== undefined || tokenPass?.remaining !== undefined ? false : undefined),
	};
}

/** Read Vercel AI Gateway credits without making a paid model request. */
export async function checkVercelAiGatewayUsage(
	auth: BoundProviderAuth,
	signal?: AbortSignal,
): Promise<VercelAiGatewayUsage> {
	try {
		const result = await runIsolatedTask(async (requestSignal) => {
			const response = await fetchSameOriginWithTimeout(VERCEL_AI_GATEWAY_CREDITS_URL, auth.baseUrl, {
				headers: mergeRequestHeaders({
					...(auth.apiKey && { Authorization: `Bearer ${auth.apiKey}` }),
					"Accept": "application/json",
					"User-Agent": piUsageUserAgent(),
				}, auth.headers),
			}, requestSignal);
			if (!response.ok) {
				await cancelResponseBody(response);
				throw new Error(`HTTP ${response.status}`);
			}
			return readResponseJson(response, requestSignal);
		}, CHECK_TIMEOUT_MS, signal);
		if (result.status === "rejected") throw result.reason;
		if (result.status !== "fulfilled") {
			throw new Error(result.status === "timed_out" ? "Request timed out" : "Request aborted");
		}
		const credits = parseVercelAiGatewayCredits(result.value);
		if (!credits) throw new Error("Invalid credits response");
		return credits;
	} catch (e: unknown) {
		return { error: `Credits unavailable: ${errorText(e)}` };
	}
}
