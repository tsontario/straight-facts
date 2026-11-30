import { HostToolError, type HostTool } from "../launcher/host-tool";
import { requestApproval, type RequestContext } from "./channel";
import { RequestError, parseRequest } from "./requests";

/**
 * The `request_approval` host tool: the only route an agent has to a reserved action
 * (decision 0002 §5, L-0006). It opens a request for the approvers and returns at once;
 * whatever they decide reaches the agent later, in its session.
 */

const text = (description: string) => ({ type: "string", description });
const hostList = (description: string) => ({ type: "array", items: { type: "string" }, maxItems: 20, description });

export function requestApprovalTool(context: RequestContext): HostTool {
	let previous: Promise<unknown> = Promise.resolve();
	return {
		name: "request_approval",
		label: "Request approval",
		description:
			"Ask an approver for an action this task may not take on its own: raising its budget, or letting it reach hosts its network doesn't allow. State the decision, the options, your recommendation and the evidence. The request goes to the approvers and this returns at once: don't wait for it. If it is approved, the action is carried out and you are told; if it is refused, the refusal binds, so don't do it another way.",
		parameters: {
			type: "object",
			properties: {
				decision: text("The decision the approver is asked to make, in a sentence or two."),
				options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6, description: "The choices, doing nothing among them." },
				recommendation: text("Which option you recommend, and why."),
				evidence: text("What shows the action is needed: the failing command, its output, the numbers."),
				action: {
					oneOf: [
						{
							type: "object",
							properties: {
								kind: { const: "budget_raise" },
								money_usd: { type: "number", minimum: 0, description: "US dollars to add to this task's budget." },
								tokens: { type: "integer", minimum: 0, description: "Tokens to add to this task's budget." },
							},
							required: ["kind", "money_usd", "tokens"],
							additionalProperties: false,
						},
						{
							type: "object",
							properties: {
								kind: { const: "network_widen" },
								hosts: hostList("Hosts to reach through the gateway, each by name (no wildcards), e.g. registry.yarnpkg.com. Reachable over HTTPS with any method."),
								methods: hostList("HTTP methods to allow over plain HTTP, e.g. GET. They hold for every host the task may reach, not only these."),
								read_only: hostList("Hosts to read, GET and HEAD only, through the gateway's read-only endpoints."),
							},
							required: ["kind"],
							additionalProperties: false,
						},
					],
				},
			},
			required: ["decision", "options", "recommendation", "evidence", "action"],
			additionalProperties: false,
		},
		async run(args, signal) {
			let request: ReturnType<typeof parseRequest>;
			try {
				request = parseRequest(args);
			} catch (error) {
				if (error instanceof RequestError) throw new HostToolError(`Not requested: ${error.message}`);
				throw error;
			}
			// One request at a time per task, so the limit on open requests holds. A request whose
			// caller has gone before its turn came is not made.
			const run = previous.then(() => {
				if (signal.aborted) throw new HostToolError("Not requested: the call was cancelled before it started.");
				return requestApproval(context, request);
			});
			previous = run.catch(() => {});
			const outcome = await run;
			if (!outcome.ok) throw new HostToolError(`Not requested (${outcome.code}): ${outcome.detail}`);
			const cited = outcome.cites.length > 0 ? ` It cites the earlier refusals on ${outcome.cites.map(issue => `#${issue}`).join(", ")}.` : "";
			return `Requested on approvals issue #${outcome.issue}.${cited} You'll be told what the approvers decide; carry on meanwhile, or finish.`;
		},
	};
}
