import type { ExecutionGateway } from "../../../../../common/ws";
import type { TosService } from "../../../../tos/tos.service";
import type { AgentState } from "../../state/executor-state.types";
import { ErrorSeverity } from "../../utils/error-classification";
import { createSenseNode, DEFAULT_SCREENSHOT_MAX_ATTEMPTS } from "./sense.node";

function createTestState(loopCount = 2): AgentState {
	return {
		taskExecutionId: 42,
		userId: 7,
		executor: {
			loopCount,
			status: "running",
		},
	} as unknown as AgentState;
}

const validScreenshotResp = {
	success: true,
	screenshotUri: "screenshots/step-3.webp",
	scaleFactor: 0.5,
	screenWidth: 1080,
	screenHeight: 2400,
	currentAppName: "Settings",
	phash: "1".repeat(64),
};

describe("createSenseNode", () => {
	it("retries transient screenshot upload failures and succeeds without failing the task", async () => {
		const sendScreenshotReq = jest
			.fn()
			.mockRejectedValueOnce(new Error("Screenshot capture failed"))
			.mockResolvedValueOnce({
				...validScreenshotResp,
				success: false,
				screenshotUri: "",
			})
			.mockResolvedValueOnce(validScreenshotResp);
		const sendActionReq = jest.fn();
		const getImageAsBase64 = jest.fn().mockResolvedValue({
			success: true,
			base64: Buffer.from("fake-webp").toString("base64"),
		});
		const sleepDelays: number[] = [];

		const senseNode = createSenseNode(
			{
				sendScreenshotReq,
				sendActionReq,
			} as unknown as ExecutionGateway,
			{
				getImageAsBase64,
			} as unknown as TosService,
			{
				initialDelayMs: 500,
				sleep: async (ms) => {
					sleepDelays.push(ms);
				},
			},
		);

		const result = await senseNode(createTestState(4));

		expect(sendScreenshotReq).toHaveBeenCalledTimes(3);
		expect(sendActionReq).not.toHaveBeenCalled();
		expect(getImageAsBase64).toHaveBeenCalledTimes(1);
		expect(sleepDelays).toEqual([500, 1000]);
		expect(result.executor?.status).not.toBe("error");
		expect(result.executor?.screenshotUri).toBe(
			validScreenshotResp.screenshotUri,
		);
		expect(result.executor?.loopCount).toBe(5);
		expect(result.executor?.executionMetrics?.senseCount).toBe(1);
	});

	it("retries when reading the uploaded screenshot from storage fails transiently", async () => {
		const sendScreenshotReq = jest.fn().mockResolvedValue(validScreenshotResp);
		const getImageAsBase64 = jest
			.fn()
			.mockResolvedValueOnce({ success: false, error: "File not found" })
			.mockResolvedValueOnce({
				success: true,
				base64: Buffer.from("fake-webp").toString("base64"),
			});

		const senseNode = createSenseNode(
			{ sendScreenshotReq } as unknown as ExecutionGateway,
			{ getImageAsBase64 } as unknown as TosService,
			{
				sleep: async () => {},
			},
		);

		const result = await senseNode(createTestState(1));

		expect(sendScreenshotReq).toHaveBeenCalledTimes(2);
		expect(getImageAsBase64).toHaveBeenCalledTimes(2);
		expect(result.executor?.status).not.toBe("error");
		expect(result.executor?.loopCount).toBe(2);
	});

	it("returns fatal SENSE_FAILED error only after exhausting all screenshot retry attempts", async () => {
		const sendScreenshotReq = jest
			.fn()
			.mockRejectedValue(new Error("Screenshot capture failed"));
		const getImageAsBase64 = jest.fn();
		const sleepDelays: number[] = [];

		const senseNode = createSenseNode(
			{ sendScreenshotReq } as unknown as ExecutionGateway,
			{ getImageAsBase64 } as unknown as TosService,
			{
				initialDelayMs: 250,
				sleep: async (ms) => {
					sleepDelays.push(ms);
				},
			},
		);

		const result = await senseNode(createTestState(3));

		expect(sendScreenshotReq).toHaveBeenCalledTimes(
			DEFAULT_SCREENSHOT_MAX_ATTEMPTS,
		);
		expect(sleepDelays).toEqual([250, 500]);
		expect(result.executor?.status).toBe("error");
		expect(result.executor?.lastError).toEqual({
			severity: ErrorSeverity.FATAL,
			code: "SENSE_FAILED",
			message: "Sense failed: Screenshot capture failed",
		});
		expect(result.executor?.loopCount).toBe(4);
	});

	it("does not retry when the execution connection is lost", async () => {
		const sendScreenshotReq = jest
			.fn()
			.mockRejectedValue(
				new Error(
					"No connection for execution 42, cannot send screenshot request",
				),
			);
		const sleep = jest.fn();

		const senseNode = createSenseNode(
			{ sendScreenshotReq } as unknown as ExecutionGateway,
			{ getImageAsBase64: jest.fn() } as unknown as TosService,
			{ sleep },
		);

		const result = await senseNode(createTestState(2));

		expect(sendScreenshotReq).toHaveBeenCalledTimes(1);
		expect(sleep).not.toHaveBeenCalled();
		expect(result.executor?.status).toBe("error");
		expect(result.executor?.lastError?.code).toBe("EXECUTION_CONNECTION_LOST");
	});

	it("stops retrying immediately when aborted during retry backoff", async () => {
		const controller = new AbortController();
		const sendScreenshotReq = jest
			.fn()
			.mockRejectedValue(new Error("Screenshot capture failed"));

		const senseNode = createSenseNode(
			{ sendScreenshotReq } as unknown as ExecutionGateway,
			{ getImageAsBase64: jest.fn() } as unknown as TosService,
			{ initialDelayMs: 5000 },
		);

		const promise = senseNode(createTestState(0), {
			signal: controller.signal,
		});

		await new Promise((resolve) => setTimeout(resolve, 20));
		controller.abort("Task cancelled");

		await expect(promise).rejects.toThrow("Task cancelled");
		expect(sendScreenshotReq).toHaveBeenCalledTimes(1);
	});
});
