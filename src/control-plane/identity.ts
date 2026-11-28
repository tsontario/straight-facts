/**
 * The factory's identity on GitHub (L-0031): its GitHub App's bot user. Every commit made
 * in a sandbox is authored and committed as this identity (decision 0002 §1), and the
 * control plane accepts only such commits from a sandbox (§5). The email is the bot's
 * noreply address, which carries its user id.
 */
export const FACTORY_BOT = {
	name: "straight-facts-factory[bot]",
	email: "362096102+straight-facts-factory[bot]@users.noreply.github.com",
} as const;
