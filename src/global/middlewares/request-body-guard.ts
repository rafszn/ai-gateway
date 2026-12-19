import cfg from "../environment.config.js";
import { sendOpenAiError } from "../library/openai-error.js";
import type { NextFunction, Request, Response } from "express";
import { HTTP_STATUS } from "../constants/http-status-codes.js";
import { ConcurrencyGate } from "../library/concurrency-gate.js";

const largeBodies = new ConcurrencyGate(cfg.GATEWAY_MAX_LARGE_BODY_REQUESTS);

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

function countsAsLargeBody(request: Request): boolean {
  const declared = request.headers["content-length"];

  if (declared === undefined) {
    return (
      request.headers["transfer-encoding"] !== undefined ||
      BODY_METHODS.has(request.method)
    );
  }

  const declaredBytes = Number(declared);

  return (
    !Number.isFinite(declaredBytes) ||
    declaredBytes >= cfg.GATEWAY_LARGE_BODY_BYTES
  );
}

export function largeBodyGuard(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (!countsAsLargeBody(request)) {
    next();
    return;
  }

  const release = largeBodies.tryAcquire();

  if (!release) {
    response.setHeader("Connection", "close");
    sendOpenAiError(
      response,
      HTTP_STATUS.SERVICE_UNAVAILABLE,
      {
        message: "The gateway is busy with large requests. Retry shortly.",
        type: "server_error",
        code: "gateway_busy",
      },
      2,
    );
    return;
  }

  response.once("finish", release);
  response.once("close", release);
  next();
}
