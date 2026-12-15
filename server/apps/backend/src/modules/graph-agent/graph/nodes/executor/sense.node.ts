import {HumanMessage} from "@langchain/core/messages";
import {RunnableConfig} from "@langchain/core/runnables";
import {Logger} from "@nestjs/common";
import {
    AgentEventSource,
    AgentEventType,
} from "../../../../../common/base/enum";
import {ExecutionGateway} from "../../../../../common/ws";
import {TosService} from "../../../../tos/tos.service";
import {
    AgentState,
    VLM_AGENT_DEFAULTS,
} from "../../state/executor-state.types";
import {ErrorSeverity} from "../../utils/error-classification";
import {
    buildExecutionConnectionLostMessage,
    isExecutionConnectionLost,
} from "../../utils/execution-connection";
import {computePHash} from "../../utils/phash";

const logger = new Logger("SenseNode");

export const DEFAULT_SCREENSHOT_MAX_ATTEMPTS = 3;
export const DEFAULT_SCREENSHOT_RETRY_DELAY_MS = 500;

export interface SenseNodeRetryOptions {
    maxAttempts?: number;
    initialDelayMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function isAbortError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return (
        error.name === "AbortError" ||
        error.message?.includes("abort") ||
        error.message?.includes("Aborted")
    );
}

function createAbortError(signal?: AbortSignal): Error {
    const reason = (signal as { reason?: unknown } | undefined)?.reason;
    const message =
        typeof reason === "string" && reason.length > 0 ? reason : "Aborted";
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(createAbortError(signal));
    }
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(signal));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Creates the executor sense node, which requests a device screenshot, loads the
 * uploaded image, and prepares the visual message for the next model turn.
 * Transient capture/upload/read failures are retried in-place without rerunning
 * the previous phone action.
 */
export function createSenseNode(
    executionGateway: ExecutionGateway,
    tosService: TosService,
    retryOptions?: SenseNodeRetryOptions,
) {
    const maxAttempts = Math.max(
        1,
        Math.floor(retryOptions?.maxAttempts ?? DEFAULT_SCREENSHOT_MAX_ATTEMPTS),
    );
    const initialDelayMs = Math.max(
        0,
        retryOptions?.initialDelayMs ?? DEFAULT_SCREENSHOT_RETRY_DELAY_MS,
    );
    const sleepFn = retryOptions?.sleep ?? sleepWithAbort;

    return async (
        state: AgentState,
        config?: RunnableConfig,
    ): Promise<Partial<AgentState>> => {
        if (config?.signal?.aborted) {
            throw createAbortError(config.signal);
        }

        const executionId = state.taskExecutionId;
        const currentChannel = "gui" as const;

        logger.log(
            `Sense node: channel=${currentChannel}, executionId=${executionId}, loop=${state.executor.loopCount}`,
        );

        const senseStart = Date.now();
        let lastError: unknown;
        let attemptsUsed = 0;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (config?.signal?.aborted) {
                throw createAbortError(config.signal);
            }
            attemptsUsed = attempt;

            try {
                const result = await handleGuiChannel(
                    state,
                    executionId,
                    executionGateway,
                    tosService,
                );

                const senseLatency = Date.now() - senseStart;
                const existingExecutor = (result as any).executor || {};
                (result as any).executor = {
                    ...existingExecutor,
                    executionMetrics: {
                        senseCount: 1,
                        totalSenseLatencyMs: senseLatency,
                        channelSwitchCount: 0,
                    },
                };

                return result;
            } catch (error: unknown) {
                if (isAbortError(error) || config?.signal?.aborted) {
                    logger.log("Sense node aborted, stopping execution");
                    throw isAbortError(error)
                        ? error
                        : createAbortError(config?.signal);
                }

                lastError = error;

                if (isExecutionConnectionLost(error)) {
                    break;
                }

                if (attempt < maxAttempts) {
                    const delayMs = initialDelayMs * attempt;
                    const errMessage =
                        error instanceof Error ? error.message : String(error);
                    logger.warn(
                        `Sense screenshot attempt ${attempt}/${maxAttempts} failed for execution ${executionId}: ${errMessage}; retrying in ${delayMs}ms`,
                    );
                    await sleepFn(delayMs, config?.signal);
                }
            }
        }

        const error =
            lastError instanceof Error
                ? lastError
                : new Error(String(lastError ?? "Unknown sense error"));
        const senseLatency = Date.now() - senseStart;
        logger.error(
            `Sense node failed after ${attemptsUsed}/${maxAttempts} attempt(s): ${error.message}`,
            error.stack,
        );
        const connectionLost = isExecutionConnectionLost(error);
        const errorMessage = connectionLost
            ? buildExecutionConnectionLostMessage(executionId)
            : `Sense failed: ${error.message}`;
        return {
            executor: {
                status: "error",
                errorMessage,
                lastError: {
                    severity: ErrorSeverity.FATAL,
                    code: connectionLost
                        ? "EXECUTION_CONNECTION_LOST"
                        : "SENSE_FAILED",
                    message: errorMessage,
                },
                loopCount: state.executor.loopCount + 1,
                executionMetrics: {
                    senseCount: 1,
                    totalSenseLatencyMs: senseLatency,
                },
            },
        } as Partial<AgentState>;
    };
}

// ============================================================

// ============================================================

async function handleGuiChannel(
    state: AgentState,
    executionId: number,
    executionGateway: ExecutionGateway,
    tosService: TosService,
): Promise<Partial<AgentState>> {
    const startTime = Date.now();
    const resp = await executionGateway.sendScreenshotReq(executionId);
    logger.log(
        `Screenshot request took ${Date.now() - startTime}ms for execution ${executionId}`,
    );

    if (!resp.success || !resp.screenshotUri) {
	        throw new Error("Screenshot request failed");
    }

    return await takeScreenshotAndReturn(
        state,
        executionId,
        executionGateway,
        tosService,
        resp,
    );
}

// ============================================================

// ============================================================

async function takeScreenshotAndReturn(
    state: AgentState,
    executionId: number,
    executionGateway: ExecutionGateway,
    tosService: TosService,
    existingResp?: {
        success: boolean;
        screenshotUri: string;
        screenWidth: number;
        screenHeight: number;
        currentAppName: string;
        phash?: string;
    },
): Promise<Partial<AgentState>> {

    const resp =
        existingResp ??
        (await (async () => {
            const startTime = Date.now();
            const r = await executionGateway.sendScreenshotReq(executionId);
            logger.log(
                `Screenshot request took ${Date.now() - startTime}ms for execution ${executionId}`,
            );
            if (!r.success || !r.screenshotUri) {
	                throw new Error("Screenshot request failed");
            }
            return r;
        })());


    const imgResult = await tosService.getImageAsBase64(resp.screenshotUri);
    if (!imgResult.success || !imgResult.base64) {
        throw new Error("Failed to read screenshot");
    }
    const ext = resp.screenshotUri.endsWith(".webp") ? "webp" : resp.screenshotUri.endsWith(".jpg") ? "jpeg" : "png";
    const screenshotDataUrl = `data:image/${ext};base64,${imgResult.base64}`;
    logger.log(`Screenshot taken successfully: ${resp.screenshotUri}`);



    let currentScreenshotHash = "";
    if (resp.phash && /^[01]{64}$/.test(resp.phash)) {
        currentScreenshotHash = resp.phash;
    } else {
        try {
            const buffer = Buffer.from(imgResult.base64, "base64");
            currentScreenshotHash = await computePHash(buffer);
        } catch (err) {
            logger.warn(`pHash computation failed in sense: ${(err as Error).message}`);
        }
    }


    const screenshotMessage = new HumanMessage({
        content: [
            {
                type: "image_url",
                image_url: screenshotDataUrl,
            },
            {
                type: "text",
                text: `Current running app: ${resp.currentAppName}`,
            },
        ],
        additional_kwargs: {
            created_at: new Date().toISOString(),
            screenshotKey: resp.screenshotUri,
        },
    });

    return {
        executor: {
            currentChannel: "gui",
            screenshotUri: resp.screenshotUri,
            screenWidth: resp.screenWidth,
            screenHeight: resp.screenHeight,
            currentAppName: resp.currentAppName,
            currentScreenshotHash,
            loopCount: state.executor.loopCount + 1,
            sharedMessages: [screenshotMessage],
        },
    } as Partial<AgentState>;
}
