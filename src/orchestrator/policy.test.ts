import { expect, test } from "bun:test";
import { OrchestratorPolicyError, loadOrchestratorPolicy, parseOrchestratorPolicy } from "./policy";

test("the policy file in this checkout allows 3 sessions at a time, 2 in one lane", async () => {
	expect(await loadOrchestratorPolicy()).toEqual({ sessions: 3, sessionsPerLane: 2 });
});

test("a policy without both limits as whole numbers from 1, the lane's at most the total, is refused with every problem", () => {
	const problems = (text: string): string => {
		try {
			parseOrchestratorPolicy(text, "p.toml");
		} catch (error) {
			expect(error).toBeInstanceOf(OrchestratorPolicyError);
			return (error as Error).message;
		}
		return "accepted";
	};
	expect(problems("sessions = 1\nsessions_per_lane = 1\n")).toBe("accepted");
	expect(problems("sessions = 0\nsessions_per_lane = 1.5\nlanes = 2\n")).toBe(
		"p.toml:\n- unknown key: lanes\n- sessions must be a whole number from 1\n- sessions_per_lane must be a whole number from 1",
	);
	expect(problems('sessions = "3"\n')).toBe("p.toml:\n- sessions must be a whole number from 1\n- sessions_per_lane must be a whole number from 1");
	expect(problems("sessions = 2\nsessions_per_lane = 3\n")).toBe("p.toml:\n- sessions_per_lane must be at most sessions");
	expect(problems("sessions = [")).toStartWith("p.toml: ");
});
