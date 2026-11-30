import { readFileSync } from "node:fs";
import { assessRelease, frozenBaseline, registerRelease } from "./release-gates";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const [mode, ...args] = process.argv.slice(2);

try {
  if (mode === "register" && args.length === 1) {
    console.log(JSON.stringify(registerRelease(readJson(args[0]!)), null, 2));
  } else if (mode === "assess" && args.length === 3) {
    const report = assessRelease(readJson(args[0]!), args[1]!, readJson(args[2]!));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
  } else if (mode === "historical" && args.length === 0) {
    const report = frozenBaseline();
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
  } else {
    throw new Error("Use register <registration.json>, assess <registration.json> <archived-sha256> <results.json>, or historical.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
