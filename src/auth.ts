import * as fs from "node:fs";
import * as path from "node:path";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import type { AuthApiKeyCredential, AuthJson, BoundProviderAuth, CodexOAuthCredential, CopilotOAuthCredential, UsageContext } from "./types.ts";
import { agentDir, resolveConfigValue } from "./config.ts";
import { httpOrigin } from "./http.ts";
import type { PiModelLike } from "./probe.ts";

// ───────── pi auth.json Access ─────────

export type StoredCredential = AuthApiKeyCredential | CodexOAuthCredential | CopilotOAuthCredential;

export function authJsonPath(): string {
	return path.join(agentDir(), "auth.json");
}

export function parseAuthJson(content: string | undefined): AuthJson {
	return content ? JSON.parse(content) as AuthJson : {};
}

export function readAuthJson(): AuthJson | undefined {
	try {
		const authPath = authJsonPath();
		if (!fs.existsSync(authPath)) return undefined;
		return parseAuthJson(fs.readFileSync(authPath, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Read a provider credential via pi's auth storage without triggering an
 * OAuth refresh. Refresh may perform unbounded provider I/O; pi refreshes
 * tokens during normal model use.
 */
export async function readStoredCredential(provider: string): Promise<StoredCredential | undefined> {
	try {
		const authPath = authJsonPath();
		if (!fs.existsSync(authPath)) return undefined;
		const { readStoredCredential: readPiStoredCredential } = await import("@earendil-works/pi-coding-agent");
		return readPiStoredCredential(provider, authPath) as StoredCredential | undefined;
	} catch {
		return undefined;
	}
}

/** Resolve effective provider auth through pi's session-owned model runtime. */
export async function resolveProviderAuth(
	ctx: Pick<UsageContext, "modelRegistry">,
	provider: string,
): Promise<{ apiKey?: string; headers?: ProviderHeaders; baseUrl?: string; source?: string } | undefined> {
	try {
		const resolved = await ctx.modelRegistry.getProviderAuth(provider) as {
			apiKey?: string;
			headers?: ProviderHeaders;
			baseUrl?: string;
			source?: string;
			auth?: { apiKey?: string; headers?: ProviderHeaders; baseUrl?: string; source?: string };
		} | undefined;
		if (!resolved) return undefined;
		// pi returns { auth, source }; pi-rust returns the auth fields at the top level.
		const auth = resolved.auth ?? resolved;
		const apiKey = auth.apiKey?.trim() || undefined;
		const headers = auth.headers;
		if (!apiKey && !Object.values(headers ?? {}).some((value) => typeof value === "string" && value.trim() !== "")) {
			return undefined;
		}
		const source = resolved.source ?? auth.source;
		return { apiKey, baseUrl: auth.baseUrl, source, ...(headers && { headers }) };
	} catch {
		return undefined;
	}
}

/** Provider catalog models, supporting both pi's provider objects and pi-rust's flat registry. */
export function getProviderModels(
	ctx: Pick<UsageContext, "modelRegistry"> | undefined,
	provider: string,
): readonly PiModelLike[] {
	const registry = ctx?.modelRegistry as {
		getProvider?: (provider: string) => unknown;
		getAll?: () => readonly unknown[];
	} | undefined;
	if (!registry) return [];
	try {
		const providerConfig = registry.getProvider?.(provider) as { getModels?: () => readonly PiModelLike[] } | undefined;
		if (typeof providerConfig?.getModels === "function") {
			const models = providerConfig.getModels();
			return Array.isArray(models) ? models : [];
		}
	} catch {
		// Fall through to the flat model list.
	}
	try {
		const models = registry.getAll?.();
		if (!Array.isArray(models)) return [];
		const matches: PiModelLike[] = [];
		for (const model of models as readonly unknown[]) {
			if (!model || typeof model !== "object") continue;
			const candidate = model as { provider?: unknown; baseUrl?: unknown };
			if (candidate.provider === provider && typeof candidate.baseUrl === "string") {
				matches.push(candidate as PiModelLike);
			}
		}
		return matches;
	} catch {
		return [];
	}
}

function validBaseUrl(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && httpOrigin(trimmed) ? trimmed : undefined;
}

/**
 * Resolve the effective request base URL for a provider. Explicit auth and
 * provider-level URLs take precedence; model URLs are accepted only when all
 * catalog models share one origin.
 */
export function resolveProviderBaseUrl(
	ctx: Pick<UsageContext, "modelRegistry">,
	provider: string,
	explicitBaseUrl?: string,
): string | undefined {
	if (explicitBaseUrl !== undefined) return validBaseUrl(explicitBaseUrl);

	try {
		const providerConfig = ctx.modelRegistry.getProvider(provider) as { baseUrl?: string } | undefined;
		if (providerConfig?.baseUrl !== undefined) return validBaseUrl(providerConfig.baseUrl);

		const modelBaseUrls = getProviderModels(ctx, provider)
			.map((model) => validBaseUrl(model.baseUrl))
			.filter((baseUrl): baseUrl is string => baseUrl !== undefined);
		const origins = new Set(modelBaseUrls.map((baseUrl) => httpOrigin(baseUrl)));
		return origins.size === 1 ? modelBaseUrls[0] : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve API-key or header-based auth together with the URL that defines its origin. */
export async function resolveBoundProviderAuth(
	ctx: Pick<UsageContext, "modelRegistry">,
	provider: string,
	providerSpecificBaseUrl?: string,
): Promise<BoundProviderAuth | undefined> {
	const resolved = await resolveProviderAuth(ctx, provider);
	if (!resolved) return undefined;
	const baseUrl = resolveProviderBaseUrl(ctx, provider, resolved.baseUrl ?? providerSpecificBaseUrl);
	return baseUrl ? {
		apiKey: resolved.apiKey, baseUrl, source: resolved.source,
		...(resolved.headers && { headers: resolved.headers }),
	} : undefined;
}

/** Access token from an OAuth credential, unless it is missing or expired. */
export function oauthAccessToken(credential: StoredCredential | undefined): string | undefined {
	if (credential?.type !== "oauth" || !credential.access) return undefined;
	if (typeof credential.expires === "number" && Date.now() >= credential.expires) return undefined;
	return credential.access;
}

/** Resolved API key from an api_key credential (env-var indirection supported). */
export function apiKeyFromCredential(credential: StoredCredential | AuthApiKeyCredential | undefined): string | undefined {
	if (credential?.type !== "api_key" || !credential.key) return undefined;
	return resolveConfigValue(credential.key)?.trim() || undefined;
}

/** First non-empty value among the given environment variables. */
export function envApiKey(...names: string[]): { key: string; source: string } | undefined {
	for (const name of names) {
		const key = process.env[name]?.trim();
		if (key) return { key, source: name };
	}
	return undefined;
}
