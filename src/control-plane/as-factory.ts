import { join } from "node:path";

/**
 * Runs a command as the factory's GitHub App (`scripts/as-factory.sh`, L-0031), with a
 * token for one repository and only the permissions the caller names (L-0024 §4).
 */

const ROOT = join(import.meta.dir, "../..");

export type Permission = "read" | "write";

export interface TokenScope {
	/** `owner/name`: the one repository the token reaches. */
	readonly repo: string;
	readonly permissions: Readonly<Record<string, Permission>>;
}

export class AsFactoryError extends Error {
	override readonly name = "AsFactoryError";
}

/** Runs `command` with a token limited to `scope`; returns its output, or throws with its error. */
export async function asFactory(command: readonly string[], scope: TokenScope): Promise<string> {
	const proc = Bun.spawn([join(ROOT, "scripts/as-factory.sh"), ...command], {
		cwd: ROOT,
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, FACTORY_TOKEN_REPO: scope.repo, FACTORY_TOKEN_PERMISSIONS: JSON.stringify(scope.permissions) },
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new AsFactoryError(`${command.slice(0, 2).join(" ")} failed (exit ${code}): ${stderr.trim().slice(0, 500)}`);
	return stdout;
}
