// Node globals the shared pool code expects, installed before anything else.

import { Buffer } from "buffer";
import process from "process";

const globals = globalThis as unknown as { Buffer?: typeof Buffer; process?: typeof process; global?: unknown };

globals.Buffer ??= Buffer;
globals.process ??= process;
globals.global ??= globalThis;

export {};
