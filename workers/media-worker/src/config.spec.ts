import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHealthcheckUrl,
  DEFAULT_WORKER_ADDR,
  isNonLoopbackAllowed,
  parseBindAddress,
  readMediaWorkerConfig,
  validateBindAddress,
} from "./config.js";

test("defaults to loopback on port 8788", () => {
  const config = readMediaWorkerConfig({});
  assert.deepEqual(config.bind, { host: "127.0.0.1", port: 8788 });
  assert.equal(config.videoDir, "/data/adhd-videos");
});

test("rejects non-loopback binds unless explicitly allowed", () => {
  assert.throws(() => validateBindAddress("0.0.0.0:8788", false), /loopback only/);
  assert.throws(() => validateBindAddress("192.168.1.10:8788", false), /loopback only/);
  assert.throws(() => validateBindAddress(":8788", false), /loopback only/);
  assert.deepEqual(validateBindAddress("localhost:8788", false), { host: "localhost", port: 8788 });
  assert.deepEqual(validateBindAddress("[::1]:8788", false), { host: "::1", port: 8788 });
  assert.deepEqual(validateBindAddress("0.0.0.0:8788", true), { host: "0.0.0.0", port: 8788 });
});

test("validates the port range", () => {
  assert.throws(() => parseBindAddress("127.0.0.1:0"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1:65536"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1:abc"), /invalid port/);
  assert.throws(() => parseBindAddress("127.0.0.1"), /must include a port/);
  assert.equal(parseBindAddress("127.0.0.1:65535").port, 65535);
});

test("reads the allow-non-loopback flag", () => {
  assert.equal(isNonLoopbackAllowed("1"), true);
  assert.equal(isNonLoopbackAllowed("true"), true);
  assert.equal(isNonLoopbackAllowed(" TRUE "), true);
  assert.equal(isNonLoopbackAllowed("0"), false);
  assert.equal(isNonLoopbackAllowed(undefined), false);
});

test("builds the healthcheck URL on loopback even for wildcard binds", () => {
  assert.equal(buildHealthcheckUrl(DEFAULT_WORKER_ADDR), "http://127.0.0.1:8788/health");
  assert.equal(buildHealthcheckUrl("0.0.0.0:9999"), "http://127.0.0.1:9999/health");
});
