#!/usr/bin/env node

import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";

function encodeString(value) {
  const data = Buffer.from(value, "utf8");
  if (data.length < 32) {
    return Buffer.concat([Buffer.from([0xa0 | data.length]), data]);
  }
  if (data.length < 256) {
    return Buffer.concat([Buffer.from([0xd9, data.length]), data]);
  }
  if (data.length < 65536) {
    const header = Buffer.allocUnsafe(3);
    header[0] = 0xda;
    header.writeUInt16BE(data.length, 1);
    return Buffer.concat([header, data]);
  }
  const header = Buffer.allocUnsafe(5);
  header[0] = 0xdb;
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

function encodeNumber(value) {
  if (!Number.isInteger(value)) {
    throw new Error(`Only integer MessagePack numbers are supported, got: ${value}`);
  }

  if (value >= 0) {
    if (value < 0x80) return Buffer.from([value]);
    if (value < 0x100) return Buffer.from([0xcc, value]);
    if (value < 0x10000) {
      const out = Buffer.allocUnsafe(3);
      out[0] = 0xcd;
      out.writeUInt16BE(value, 1);
      return out;
    }
    const out = Buffer.allocUnsafe(5);
    out[0] = 0xce;
    out.writeUInt32BE(value >>> 0, 1);
    return out;
  }

  if (value >= -32) return Buffer.from([0xe0 | (value + 32)]);
  if (value >= -128) {
    const out = Buffer.allocUnsafe(2);
    out[0] = 0xd0;
    out.writeInt8(value, 1);
    return out;
  }
  if (value >= -32768) {
    const out = Buffer.allocUnsafe(3);
    out[0] = 0xd1;
    out.writeInt16BE(value, 1);
    return out;
  }
  const out = Buffer.allocUnsafe(5);
  out[0] = 0xd2;
  out.writeInt32BE(value, 1);
  return out;
}

function encodeArray(value) {
  const parts = value.map((item) => encodeMsgpack(item));
  let header;
  if (value.length < 16) {
    header = Buffer.from([0x90 | value.length]);
  } else if (value.length < 65536) {
    header = Buffer.allocUnsafe(3);
    header[0] = 0xdc;
    header.writeUInt16BE(value.length, 1);
  } else {
    header = Buffer.allocUnsafe(5);
    header[0] = 0xdd;
    header.writeUInt32BE(value.length, 1);
  }
  return Buffer.concat([header, ...parts]);
}

function encodeMap(value) {
  const entries = Array.isArray(value) ? value : Object.entries(value);
  let header;
  if (entries.length < 16) {
    header = Buffer.from([0x80 | entries.length]);
  } else if (entries.length < 65536) {
    header = Buffer.allocUnsafe(3);
    header[0] = 0xde;
    header.writeUInt16BE(entries.length, 1);
  } else {
    header = Buffer.allocUnsafe(5);
    header[0] = 0xdf;
    header.writeUInt32BE(entries.length, 1);
  }
  const body = [];
  for (const [key, item] of entries) {
    body.push(encodeMsgpack(String(key)));
    body.push(encodeMsgpack(item));
  }
  return Buffer.concat([header, ...body]);
}

function encodeMsgpack(value) {
  if (value === null || value === undefined) return Buffer.from([0xc0]);
  if (typeof value === "boolean") return Buffer.from([value ? 0xc3 : 0xc2]);
  if (typeof value === "number") return encodeNumber(value);
  if (typeof value === "string") return encodeString(value);
  if (Array.isArray(value)) return encodeArray(value);
  if (typeof value === "object") return encodeMap(value);
  throw new Error(`Unsupported MessagePack value: ${typeof value}`);
}

function loadSpec(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function appendEvent(eventFile, event) {
  mkdirSync(dirname(eventFile), { recursive: true });
  appendFileSync(eventFile, encodeMsgpack(event));
}

function cleanupFiles(paths) {
  for (const path of paths ?? []) {
    try {
      rmSync(path, { force: true });
    } catch {}
  }
}

async function main() {
  const specPath = process.argv[2];
  if (!specPath) {
    throw new Error("Missing subagent runner spec path");
  }

  const spec = loadSpec(specPath);
  cleanupFiles([specPath]);
  const runId = String(spec.runId ?? "unknown");
  const eventFile = String(spec.eventFile);
  const argv = Array.isArray(spec.argv) ? spec.argv.map(String) : null;
  if (!argv || argv.length === 0) {
    throw new Error("Invalid subagent runner argv");
  }

  appendEvent(eventFile, { v: 1, type: "start", runId, ts: Date.now() });

  const child = spawn(argv[0], argv.slice(1), {
    cwd: spec.cwd ? String(spec.cwd) : process.cwd(),
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: "inherit",
  });

  appendEvent(eventFile, {
    v: 1,
    type: "child_started",
    runId,
    pid: child.pid ?? -1,
    ts: Date.now(),
  });

  let settled = false;
  const finish = (event, exitCode) => {
    if (settled) return;
    settled = true;
    appendEvent(eventFile, { v: 1, runId, ts: Date.now(), ...event });
    cleanupFiles(spec.cleanupFiles);
    process.exit(exitCode);
  };

  child.on("error", (error) => {
    finish({ type: "error", message: error.message }, 1);
  });

  child.on("exit", (code, signal) => {
    finish(
      {
        type: "done",
        exitCode: Number.isInteger(code) ? code : 1,
        signal: signal ?? null,
      },
      Number.isInteger(code) ? code : 1,
    );
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
