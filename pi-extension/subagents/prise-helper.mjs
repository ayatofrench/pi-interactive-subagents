#!/usr/bin/env node

import net from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";

const CONTROL_DIR = process.env.PI_PRISE_CONTROL_DIR || "/tmp/pi-prise-control";
const PRISE_SOCKET = process.env.PI_PRISE_SOCKET || `/tmp/prise-${process.getuid?.() ?? 0}.sock`;
const CONTROL_TIMEOUT_MS = 8000;
const RPC_TIMEOUT_MS = 5000;
const WAIT_RUN_START_TIMEOUT_MS = Number(process.env.PI_PRISE_RUN_START_TIMEOUT_MS || 15000);

class IncompleteMessageError extends Error {
  constructor() {
    super("Incomplete MessagePack payload");
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function controlHint() {
  return (
    `Prise control companion did not respond. ` +
    `Install the companion init.lua from pi-interactive-subagents/docs/prise-init.lua ` +
    `and start pi with PI_SUBAGENT_MUX=prise. ` +
    `Optional: set PI_PRISE_CONTROL_DIR to isolate multiple Prise clients.`
  );
}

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

function encodeBinary(value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (data.length < 256) {
    return Buffer.concat([Buffer.from([0xc4, data.length]), data]);
  }
  if (data.length < 65536) {
    const header = Buffer.allocUnsafe(3);
    header[0] = 0xc5;
    header.writeUInt16BE(data.length, 1);
    return Buffer.concat([header, data]);
  }
  const header = Buffer.allocUnsafe(5);
  header[0] = 0xc6;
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
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return encodeBinary(value);
  if (typeof value === "boolean") return Buffer.from([value ? 0xc3 : 0xc2]);
  if (typeof value === "number") return encodeNumber(value);
  if (typeof value === "string") return encodeString(value);
  if (Array.isArray(value)) return encodeArray(value);
  if (typeof value === "object") return encodeMap(value);
  throw new Error(`Unsupported MessagePack value: ${typeof value}`);
}

function need(buffer, offset, bytes) {
  if (offset + bytes > buffer.length) throw new IncompleteMessageError();
}

function decodeString(buffer, offset, length) {
  need(buffer, offset, length);
  return {
    value: buffer.toString("utf8", offset, offset + length),
    offset: offset + length,
  };
}

function decodeMap(buffer, offset, size) {
  const value = {};
  let cursor = offset;
  for (let i = 0; i < size; i += 1) {
    const keyDecoded = decodeMsgpack(buffer, cursor);
    cursor = keyDecoded.offset;
    const valDecoded = decodeMsgpack(buffer, cursor);
    cursor = valDecoded.offset;
    value[String(keyDecoded.value)] = valDecoded.value;
  }
  return { value, offset: cursor };
}

function decodeArray(buffer, offset, size) {
  const value = [];
  let cursor = offset;
  for (let i = 0; i < size; i += 1) {
    const decoded = decodeMsgpack(buffer, cursor);
    value.push(decoded.value);
    cursor = decoded.offset;
  }
  return { value, offset: cursor };
}

function decodeMsgpack(buffer, offset = 0) {
  need(buffer, offset, 1);
  const byte = buffer[offset];
  let cursor = offset + 1;

  if (byte <= 0x7f) return { value: byte, offset: cursor };
  if (byte >= 0xe0) return { value: byte - 0x100, offset: cursor };
  if ((byte & 0xe0) === 0xa0) return decodeString(buffer, cursor, byte & 0x1f);
  if ((byte & 0xf0) === 0x90) return decodeArray(buffer, cursor, byte & 0x0f);
  if ((byte & 0xf0) === 0x80) return decodeMap(buffer, cursor, byte & 0x0f);

  switch (byte) {
    case 0xc0:
      return { value: null, offset: cursor };
    case 0xc2:
      return { value: false, offset: cursor };
    case 0xc3:
      return { value: true, offset: cursor };
    case 0xc4:
      need(buffer, cursor, 1);
      return {
        value: buffer.subarray(cursor + 1, cursor + 1 + buffer.readUInt8(cursor)),
        offset: cursor + 1 + buffer.readUInt8(cursor),
      };
    case 0xc5: {
      need(buffer, cursor, 2);
      const length = buffer.readUInt16BE(cursor);
      need(buffer, cursor + 2, length);
      return {
        value: buffer.subarray(cursor + 2, cursor + 2 + length),
        offset: cursor + 2 + length,
      };
    }
    case 0xc6: {
      need(buffer, cursor, 4);
      const length = buffer.readUInt32BE(cursor);
      need(buffer, cursor + 4, length);
      return {
        value: buffer.subarray(cursor + 4, cursor + 4 + length),
        offset: cursor + 4 + length,
      };
    }
    case 0xcc:
      need(buffer, cursor, 1);
      return { value: buffer.readUInt8(cursor), offset: cursor + 1 };
    case 0xcd:
      need(buffer, cursor, 2);
      return { value: buffer.readUInt16BE(cursor), offset: cursor + 2 };
    case 0xce:
      need(buffer, cursor, 4);
      return { value: buffer.readUInt32BE(cursor), offset: cursor + 4 };
    case 0xd0:
      need(buffer, cursor, 1);
      return { value: buffer.readInt8(cursor), offset: cursor + 1 };
    case 0xd1:
      need(buffer, cursor, 2);
      return { value: buffer.readInt16BE(cursor), offset: cursor + 2 };
    case 0xd2:
      need(buffer, cursor, 4);
      return { value: buffer.readInt32BE(cursor), offset: cursor + 4 };
    case 0xd9:
      need(buffer, cursor, 1);
      return decodeString(buffer, cursor + 1, buffer.readUInt8(cursor));
    case 0xda:
      need(buffer, cursor, 2);
      return decodeString(buffer, cursor + 2, buffer.readUInt16BE(cursor));
    case 0xdb:
      need(buffer, cursor, 4);
      return decodeString(buffer, cursor + 4, buffer.readUInt32BE(cursor));
    case 0xdc:
      need(buffer, cursor, 2);
      return decodeArray(buffer, cursor + 2, buffer.readUInt16BE(cursor));
    case 0xdd:
      need(buffer, cursor, 4);
      return decodeArray(buffer, cursor + 4, buffer.readUInt32BE(cursor));
    case 0xde:
      need(buffer, cursor, 2);
      return decodeMap(buffer, cursor + 2, buffer.readUInt16BE(cursor));
    case 0xdf:
      need(buffer, cursor, 4);
      return decodeMap(buffer, cursor + 4, buffer.readUInt32BE(cursor));
    default:
      throw new Error(`Unsupported MessagePack byte 0x${byte.toString(16)}`);
  }
}

class PriseRpcClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.notificationHandler = null;
  }

  async connect() {
    if (!existsSync(this.socketPath)) {
      throw new Error(`Prise server socket not found: ${this.socketPath}`);
    }

    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      this.socket = socket;
      socket.on("connect", resolve);
      socket.on("error", reject);
      socket.on("data", (chunk) => this.onData(chunk));
      socket.on("close", () => {
        for (const { reject: rejectPending } of this.pending.values()) {
          rejectPending(new Error("Prise RPC socket closed"));
        }
        this.pending.clear();
      });
    });
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length > 0) {
      let decoded;
      try {
        decoded = decodeMsgpack(this.buffer, 0);
      } catch (error) {
        if (error instanceof IncompleteMessageError) return;
        throw error;
      }

      this.buffer = this.buffer.subarray(decoded.offset);
      this.handleMessage(decoded.value);
    }
  }

  handleMessage(message) {
    if (!Array.isArray(message) || message.length < 3) return;
    const type = message[0];
    if (type === 1 && message.length >= 4) {
      const pending = this.pending.get(message[1]);
      if (!pending) return;
      this.pending.delete(message[1]);
      if (message[2] != null) {
        pending.reject(new Error(String(message[2])));
      } else {
        pending.resolve(message[3]);
      }
      return;
    }

    if (type === 2 && typeof message[1] === "string") {
      this.notificationHandler?.(message[1], message[2]);
    }
  }

  async request(method, params) {
    if (!this.socket) throw new Error("Prise RPC client is not connected");
    const id = this.nextId;
    this.nextId += 1;

    const payload = encodeMsgpack([0, id, method, params]);
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for Prise RPC response to ${method}`));
      }, RPC_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.socket.write(payload);
    });

    return result;
  }
}

class TextScreen {
  constructor() {
    this.rows = 0;
    this.cols = 0;
    this.grid = [];
  }

  resize(rows, cols) {
    this.rows = Math.max(0, Number(rows) || 0);
    this.cols = Math.max(0, Number(cols) || 0);
    this.grid = Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, () => " "));
  }

  ensureSize(row, col) {
    if (this.rows === 0 || this.cols === 0) {
      this.resize(Math.max(24, row + 1), Math.max(80, col + 1));
      return;
    }

    if (row < this.rows && col < this.cols) return;

    const newRows = Math.max(this.rows, row + 1);
    const newCols = Math.max(this.cols, col + 1);
    const next = Array.from({ length: newRows }, (_, rowIndex) => {
      const existing = rowIndex < this.grid.length ? this.grid[rowIndex] : [];
      return Array.from({ length: newCols }, (_, colIndex) => existing[colIndex] ?? " ");
    });
    this.rows = newRows;
    this.cols = newCols;
    this.grid = next;
  }

  write(row, col, cells) {
    if (!Array.isArray(cells)) return;
    let cursor = Number(col) || 0;
    const y = Number(row) || 0;
    this.ensureSize(y, cursor);

    for (const cell of cells) {
      if (!Array.isArray(cell) || cell.length === 0) continue;
      const grapheme = typeof cell[0] === "string" ? cell[0] : " ";
      const repeat = cell[2] == null ? 1 : Math.max(1, Number(cell[2]) || 1);
      const width = cell[3] == null ? 1 : Math.max(1, Number(cell[3]) || 1);

      for (let i = 0; i < repeat; i += 1) {
        this.ensureSize(y, cursor + width - 1);
        this.grid[y][cursor] = grapheme;
        for (let spacer = 1; spacer < width; spacer += 1) {
          this.grid[y][cursor + spacer] = "";
        }
        cursor += width;
      }
    }
  }

  apply(events) {
    if (!Array.isArray(events)) return false;
    let sawFlush = false;

    for (const event of events) {
      if (!Array.isArray(event) || event.length < 2) continue;
      const [name, args] = event;
      if (name === "flush") {
        sawFlush = true;
        continue;
      }
      if (!Array.isArray(args)) continue;

      if (name === "resize" && args.length >= 3) {
        this.resize(args[1], args[2]);
        continue;
      }
      if (name === "write" && args.length >= 4) {
        this.write(args[1], args[2], args[3]);
      }
    }

    return sawFlush;
  }

  tail(lines) {
    const rendered = this.grid.map((row) => row.join("").replace(/[ \t\u0000]+$/u, ""));
    return rendered.slice(-Math.max(1, lines)).join("\n");
  }
}

async function rpcRequest(method, params) {
  const client = new PriseRpcClient(PRISE_SOCKET);
  await client.connect();
  try {
    return await client.request(method, params);
  } finally {
    client.close();
  }
}

async function captureScreen(ptyId, lines) {
  const client = new PriseRpcClient(PRISE_SOCKET);
  const screen = new TextScreen();
  let flushSeen = false;
  let sawRedraw = false;
  let resolveFlush;
  const flushPromise = new Promise((resolve) => {
    resolveFlush = resolve;
  });

  client.notificationHandler = (method, params) => {
    if (method !== "redraw") return;
    sawRedraw = true;
    if (screen.apply(params)) {
      flushSeen = true;
      resolveFlush();
    }
  };

  await client.connect();
  try {
    await client.request("attach_pty", [ptyId, false]);

    if (!flushSeen) {
      await Promise.race([
        flushPromise,
        (async () => {
          const deadline = Date.now() + 1000;
          while (Date.now() < deadline) {
            if (flushSeen) return;
            if (sawRedraw) {
              await sleep(80);
              return;
            }
            await sleep(25);
          }
        })(),
      ]);
    }

    try {
      await client.request("detach_pty", [ptyId]);
    } catch {
      // Best-effort cleanup.
    }
  } finally {
    client.close();
  }

  return screen.tail(lines);
}

async function controlRequest(action, args) {
  mkdirSync(CONTROL_DIR, { recursive: true });
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const requestPath = `${CONTROL_DIR}/req-${id}.txt`;
  const responsePath = `${CONTROL_DIR}/res-${id}.txt`;
  writeFileSync(requestPath, [action, ...args].join("\n"), "utf8");

  const deadline = Date.now() + CONTROL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(responsePath)) {
      const raw = readFileSync(responsePath, "utf8");
      try {
        unlinkSync(responsePath);
      } catch {}
      try {
        unlinkSync(requestPath);
      } catch {}

      const lines = raw.replace(/\r/g, "").split("\n");
      const status = lines[0] || "error";
      const payload = lines.slice(1).join("\n").trim();
      if (status !== "ok") {
        throw new Error(payload || controlHint());
      }
      return payload;
    }
    await sleep(50);
  }

  try {
    rmSync(requestPath, { force: true });
  } catch {}
  throw new Error(controlHint());
}

function parsePtyId(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid Prise PTY id: ${raw}`);
  }
  return value;
}

function decodeMsgpackStream(buffer, startOffset = 0) {
  const events = [];
  let offset = Math.max(0, startOffset);

  while (offset < buffer.length) {
    try {
      const decoded = decodeMsgpack(buffer, offset);
      events.push(decoded.value);
      offset = decoded.offset;
    } catch (error) {
      if (error instanceof IncompleteMessageError) {
        break;
      }
      throw error;
    }
  }

  return { events, offset };
}

async function waitForRunDone(eventFile) {
  let offset = 0;
  const start = Date.now();

  while (true) {
    if (existsSync(eventFile)) {
      const buffer = readFileSync(eventFile);
      if (buffer.length < offset) {
        offset = 0;
      }

      const decoded = decodeMsgpackStream(buffer, offset);
      offset = decoded.offset;

      for (const event of decoded.events) {
        if (!event || typeof event !== "object") continue;
        if (event.type === "done") {
          process.stdout.write(String(event.exitCode ?? 1));
          return;
        }
        if (event.type === "error") {
          throw new Error(event.message ? String(event.message) : "Prise subagent runner failed");
        }
      }
    } else if (Date.now() - start > WAIT_RUN_START_TIMEOUT_MS) {
      throw new Error(`Timed out waiting for Prise event stream: ${eventFile}`);
    }

    await sleep(100);
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command) {
    throw new Error("Missing prise-helper command");
  }

  if (command === "spawn-tab") {
    const title = args.join(" ");
    const result = await controlRequest("spawn_tab", [title]);
    process.stdout.write(result);
    return;
  }

  if (command === "rename-tab") {
    await controlRequest("rename_tab", [args.join(" ")]);
    return;
  }

  if (command === "rename-workspace") {
    await controlRequest("rename_workspace", [args.join(" ")]);
    return;
  }

  if (command === "write-pty") {
    const [idRaw, ...rest] = args;
    await rpcRequest("write_pty", [parsePtyId(idRaw), Buffer.from(rest.join(" ") + "\r", "utf8")]);
    return;
  }

  if (command === "close-pty") {
    await rpcRequest("close_pty", [parsePtyId(args[0])]);
    return;
  }

  if (command === "read-screen") {
    const ptyId = parsePtyId(args[0]);
    const lines = args[1] ? parsePtyId(args[1]) : 50;
    const result = await captureScreen(ptyId, lines);
    process.stdout.write(result);
    return;
  }

  if (command === "wait-run-done") {
    if (!args[0]) {
      throw new Error("Missing event file path");
    }
    await waitForRunDone(args[0]);
    return;
  }

  throw new Error(`Unknown prise-helper command: ${command}`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
