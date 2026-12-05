import { serveRuntime } from "./runtime.mjs";

await serveRuntime(process.argv[2]!);
