import { runPersistentWorker } from "./persistent-worker";
import { prepareWorker } from "./startup";

export async function runPersistentEntry() {
  runPersistentWorker(await prepareWorker(false));
}
