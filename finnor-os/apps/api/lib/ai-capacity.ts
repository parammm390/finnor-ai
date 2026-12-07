import productionContract from "../../../../infra/deployment/production.contract.json";

export function mantleModelTransport(): boolean {
  return process.env.FINNOR_LLM_TRANSPORT === "bedrock-mantle";
}

export function modelSelectionUnavailable(selection?: string | null): boolean {
  return mantleModelTransport()
    ? selection === "ergo" || selection === "sonnet"
    : selection === "mantle-openai-oss" || selection === "mantle-qwen";
}

export function unavailableModelResponse(): Response {
  return Response.json({ code: "model_unavailable", error: "This model is unavailable. Choose another model." },
    { status: 422, headers: { "Cache-Control": "no-store" } });
}

const release: { requiredMigrationHead: string; ec2AiCapacity?: string } = productionContract.release;

export const aiCapacityUnavailable = {
  status: 503,
  error: "AI is unavailable in this deployment. You can still browse your workspace and use direct data reads.",
  detail: { code: "ai_capacity_disabled", state: "disabled" },
} as const;

export function productionAiCapacityDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return release.ec2AiCapacity === "disabled"
    && env.FINNOR_ENVIRONMENT === "production"
    && env.FINNOR_EC2_AI_CAPACITY === "disabled";
}
