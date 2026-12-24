import {beforeEach} from "node:test";
import {setImmediate} from "node:timers/promises";

// Flush test:dequeue to the parent before synchronous fixture or lock waits
// can block this worker's event loop.
beforeEach(() => setImmediate());
