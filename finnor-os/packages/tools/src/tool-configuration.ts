// The API and planner see the release's provider names, never another
// process's credentials. Tenant permissions and live health still apply.
export function toolConfigured(name: string): boolean {
  const raw = process.env.FINNOR_CONFIGURED_TOOLS;
  if (raw === undefined) {
    return process.env.FINNOR_WORKER_RUNTIME !== "ec2" &&
      !(process.env.FINNOR_ENVIRONMENT === "production" && process.env.FINNOR_LLM_TRANSPORT === "bedrock-mantle");
  }
  try {
    const tools: unknown = JSON.parse(raw);
    return Array.isArray(tools) && tools.every(tool => typeof tool === "string") && tools.includes(name);
  } catch {
    return false;
  }
}

// Legacy installations use Exa. A release can explicitly choose Parallel for
// public search without enabling the separate owner-only remote jobs.
export function searchProvider(): "exa" | "parallel" | null {
  if (toolConfigured("exa")) return "exa";
  return toolConfigured("parallel_search") ? "parallel" : null;
}

export function actionConfigured(action: string): boolean {
  if (action === "search_web") return searchProvider() !== null;
  if (action === "computer_task") return toolConfigured("steel");
  return true;
}
