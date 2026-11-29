import { createSign } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../util/guards";
import type { TokenScope } from "./as-factory";

/**
 * Installation tokens for the factory's GitHub App (L-0031), minted in process for API
 * calls the control plane makes often, such as the approvals channel's. Each token is for
 * one repository and only the permissions asked for, like `scripts/as-factory.sh`'s, and is
 * kept until shortly before it expires, so a poll doesn't cost a token each time.
 *
 * Protected core (L-0001): this issues credentials. The App's credentials stay outside the
 * repository, where `scripts/as-factory.sh` reads them.
 */

const API = "https://api.github.com";
const CONFIG_DIR = process.env.STRAIGHT_FACTS_CONFIG ?? join(homedir(), ".config/straight-facts");
/** A cached token is replaced this long before it expires. */
const RENEW_MS = 5 * 60_000;
const TIMEOUT_MS = 30_000;

export class GitHubAppError extends Error {
	override readonly name = "GitHubAppError";
}

const cache = new Map<string, Promise<{ token: string; expires: number }>>();
const cacheKey = (scope: TokenScope): string => JSON.stringify([scope.repo, Object.entries(scope.permissions).sort()]);

/** A token for `scope`, from the cache while it has more than five minutes left. */
export async function appToken(scope: TokenScope): Promise<string> {
	const key = cacheKey(scope);
	const cached = cache.get(key);
	const held = cached ? await cached.catch(() => undefined) : undefined;
	if (held && held.expires - Date.now() > RENEW_MS) return held.token;
	const minted = mint(scope);
	cache.set(key, minted);
	return (await minted).token;
}

/** Drops `scope`'s cached token, which GitHub refused, so the next call mints another. */
export function forgetAppToken(scope: TokenScope): void {
	cache.delete(cacheKey(scope));
}

async function mint(scope: TokenScope): Promise<{ token: string; expires: number }> {
	const app: unknown = await Bun.file(join(CONFIG_DIR, "github-app.json")).json();
	const key = await Bun.file(join(CONFIG_DIR, "github-app.pem")).text();
	if (!isRecord(app) || (typeof app.app_id !== "number" && typeof app.app_id !== "string")) throw new GitHubAppError("github-app.json has no app_id");
	const jwt = appJwt(String(app.app_id), key);
	const installation = await call("GET", `/repos/${scope.repo}/installation`, jwt);
	if (!isRecord(installation) || typeof installation.id !== "number") throw new GitHubAppError(`the App is not installed on ${scope.repo}`);
	const name = scope.repo.slice(scope.repo.indexOf("/") + 1);
	const granted = await call("POST", `/app/installations/${installation.id}/access_tokens`, jwt, { repositories: [name], permissions: scope.permissions });
	if (!isRecord(granted) || typeof granted.token !== "string" || typeof granted.expires_at !== "string") throw new GitHubAppError("GitHub returned no installation token");
	return { token: granted.token, expires: Date.parse(granted.expires_at) };
}

/** The App's own short-lived JWT, signed with its private key (RS256). */
function appJwt(appId: string, privateKey: string): string {
	const now = Math.floor(Date.now() / 1000);
	const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`;
	return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
}

async function call(method: string, path: string, bearer: string, body?: unknown): Promise<unknown> {
	const response = await fetch(`${API}${path}`, {
		method,
		headers: { Authorization: `Bearer ${bearer}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new GitHubAppError(`${method} ${path}: HTTP ${response.status}`);
	return response.json();
}
