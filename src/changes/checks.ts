import { FACTORY_BOT } from "../control-plane/identity";
import { READ_ONLY_ENDPOINTS, endpointUrl } from "../gateway/endpoints";

/**
 * The checks a submission's commits pass before the control plane pushes them (decision
 * 0002 §5), the parts that need no git: whose commits they are, and lockfiles that name
 * the gateway.
 */

export interface CommitIdentity {
	readonly sha: string;
	readonly authorName: string;
	readonly authorEmail: string;
	readonly committerName: string;
	readonly committerEmail: string;
}

/** The `git log --format` that `parseCommits` reads: fields split by NUL, commits by a record separator. */
export const COMMIT_FORMAT = "%H%x00%an%x00%ae%x00%cn%x00%ce%x1e";

export function parseCommits(text: string): CommitIdentity[] {
	return text
		.split("\x1e")
		.map(record => record.replace(/^\n/, ""))
		.filter(record => record !== "")
		.map(record => {
			const [sha = "", authorName = "", authorEmail = "", committerName = "", committerEmail = ""] = record.split("\0");
			return { sha, authorName, authorEmail, committerName, committerEmail };
		});
}

/** The commits not both authored and committed by the factory bot (L-0031). */
export function foreignCommits(commits: readonly CommitIdentity[]): string[] {
	const bot = (name: string, email: string): boolean => name === FACTORY_BOT.name && email === FACTORY_BOT.email;
	return commits.filter(commit => !bot(commit.authorName, commit.authorEmail) || !bot(commit.committerName, commit.committerEmail)).map(commit => commit.sha);
}

const NPM = READ_ONLY_ENDPOINTS.find(endpoint => endpoint.host === "registry.npmjs.org");

/** Lockfiles that record each package's registry URL. */
export function isLockfile(path: string): boolean {
	return path === "bun.lock" || path.endsWith("/bun.lock");
}

/**
 * A lockfile written in a sandbox records packages at the gateway's npm endpoint, which
 * exists only there. This points them back at the public registry the endpoint reads
 * from; the lockfile's integrity hashes still pin each package. Undefined if nothing in
 * `text` names the gateway.
 */
export function rewriteLockfile(text: string): string | undefined {
	if (!NPM) throw new Error("no npm endpoint is defined");
	const gateway = `${endpointUrl(NPM)}/`;
	return text.includes(gateway) ? text.replaceAll(gateway, `${NPM.upstream}/`) : undefined;
}
