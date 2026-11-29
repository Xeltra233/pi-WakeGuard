import assert from "node:assert/strict";
import test from "node:test";
import { classifyFailure } from "../dist/probe.js";

for (const status of [401, 503]) {
  for (const contentType of [undefined, "text/plain", "application/json"]) {
    test(`JSON ${status} with Content-Type ${contentType ?? "missing"} stays a provider failure`, () => {
      assert.equal(classifyFailure({
        status,
        contentType,
        errorMessage: `${status}: {"error":{"message":"upstream connection reset"}}`,
      }), "api");
    });
  }
}

test("older hosts without response metadata still use the JSON envelope", () => {
  assert.equal(classifyFailure({ errorMessage: '503: {"error":"upstream unavailable"}' }), "api");
});

test("truncated JSON errors remain provider evidence when metadata lacks Content-Type", () => {
  assert.equal(classifyFailure({
    status: 503,
    errorMessage: '503: {"error":"upstream ... [truncated 1200 chars]',
  }), "api");
});

test("HTML gateways remain outages even with recorded metadata", () => {
  assert.equal(classifyFailure({
    status: 503,
    contentType: "text/html",
    errorMessage: "503: <html>Service Unavailable</html>",
  }), "outage");
});

test("a broken successful response stream is still an outage", () => {
  assert.equal(classifyFailure({
    status: 200,
    contentType: "text/event-stream",
    errorMessage: "stream disconnected",
  }), "outage");
});

test("a conflicting envelope cannot override the recorded HTTP response", () => {
  assert.equal(classifyFailure({
    status: 502,
    contentType: "text/html",
    errorMessage: '401: {"error":"unauthorized"}',
  }), "outage");
});
