import { expect, test } from "bun:test";
import { GatewayConfigError, parseGatewayConfig } from "./config";

const valid = { task: "t-1", lane: "lane-0001", repo: "tsontario/straight-facts", profile: { name: "web", hosts: ["example.com"], methods: ["GET"], readOnly: ["github.com"] } };
const model = { proxy: "http://host.docker.internal:7777", token: "a".repeat(40) };

function withProfile(profile: Record<string, unknown>): string {
	return JSON.stringify({ ...valid, profile: { ...valid.profile, ...profile } });
}

test("accepts a valid config, with or without a model route, and a tool route only with one", () => {
	expect(parseGatewayConfig(JSON.stringify(valid))).toEqual({ ...valid, model: undefined, tools: false });
	expect(parseGatewayConfig(JSON.stringify({ ...valid, model }))).toEqual({ ...valid, model, tools: false });
	expect(parseGatewayConfig(JSON.stringify({ ...valid, model, tools: false }))).toEqual({ ...valid, model, tools: false });
	expect(parseGatewayConfig(JSON.stringify({ ...valid, model, tools: true }))).toEqual({ ...valid, model, tools: true });
});

test("refuses a config that would widen what the gateway forwards", () => {
	const invalid = [
		withProfile({ hosts: ["example.com:443"] }),
		withProfile({ hosts: ["Example.com"] }),
		withProfile({ hosts: ["exa mple.com"] }),
		withProfile({ hosts: "example.com" }),
		withProfile({ methods: ["CONNECT"] }),
		withProfile({ readOnly: ["gitlab.com"] }),
		JSON.stringify({ profile: valid.profile }),
		// A lane or repo a halt scope could not name.
		JSON.stringify({ ...valid, lane: "Lane 1" }),
		JSON.stringify({ ...valid, repo: "straight-facts" }),
		JSON.stringify({ ...valid, repo: "tsontario/straight-facts/extra" }),
		// A model route anywhere but a plain host:port, or with a short or odd token.
		JSON.stringify({ ...valid, model: { ...model, proxy: "http://host.docker.internal:7777/v1?x=1" } }),
		JSON.stringify({ ...valid, model: { ...model, proxy: "https://host.docker.internal:7777" } }),
		JSON.stringify({ ...valid, model: { ...model, token: "short" } }),
		JSON.stringify({ ...valid, model: { ...model, token: `${"a".repeat(40)}\r\nX: y` } }),
		// A tool route without the model proxy it forwards to, or a flag that isn't one.
		JSON.stringify({ ...valid, tools: true }),
		JSON.stringify({ ...valid, model, tools: "true" }),
		JSON.stringify({ ...valid, model, tools: 1 }),
	];
	const accepted = invalid.filter(text => {
		try {
			parseGatewayConfig(text);
			return true;
		} catch (error) {
			if (error instanceof GatewayConfigError) return false;
			throw error;
		}
	});
	expect(accepted).toEqual([]);
});
