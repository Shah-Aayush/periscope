#!/usr/bin/env node
// Serves test-pages/ (with the playground's fake /api) on http://127.0.0.1:8765
// so you, or Bob IDE, can try Periscope against a known page. Ctrl+C to stop.
import { startServer } from "./lib.mjs";
await startServer(8765);
console.log("Playground: http://127.0.0.1:8765/playground/");
