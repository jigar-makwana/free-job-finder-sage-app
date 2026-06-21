import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import { errorHandler } from "./error.js";
import { badRequest, HttpError } from "../lib/httpError.js";

function mockRes(): Response & { _status: number; _body: unknown } {
  const res = {
    _status: 0,
    _body: undefined as unknown,
    status(code: number) {
      this._status = code;
      return this;
    },
    json(body: unknown) {
      this._body = body;
      return this;
    }
  };
  return res as unknown as Response & { _status: number; _body: unknown };
}

const run = (err: unknown) => {
  const res = mockRes();
  errorHandler(err, {} as Request, res, () => undefined);
  return res;
};

describe("errorHandler", () => {
  it("maps malformed JSON (body-parser) to 400, not 500", () => {
    // Shape produced by body-parser for invalid JSON bodies.
    const err = Object.assign(new SyntaxError("Unexpected token"), {
      status: 400,
      statusCode: 400,
      type: "entity.parse.failed"
    });
    const res = run(err);
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ error: "Malformed JSON in request body" });
  });

  it("maps an oversized body (413) to a client error", () => {
    const err = Object.assign(new Error("too large"), { status: 413, type: "entity.too.large" });
    const res = run(err);
    expect(res._status).toBe(413);
    expect(res._body).toEqual({ error: "Request body too large" });
  });

  it("still returns 500 for unexpected errors", () => {
    const res = run(new Error("boom"));
    expect(res._status).toBe(500);
    expect(res._body).toEqual({ error: "Internal server error" });
  });

  it("preserves explicit HttpError status", () => {
    const res = run(badRequest("nope"));
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ error: "nope", details: undefined });
    expect(badRequest("x")).toBeInstanceOf(HttpError);
  });
});
