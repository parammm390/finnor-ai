import productionContract from "../../../../infra/deployment/production.contract.json";

const release: { requiredMigrationHead: string; ec2AiCapacity?: string } = productionContract.release;

export function productionAiCapacityDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return release.ec2AiCapacity === "disabled"
    && env.FINNOR_ENVIRONMENT === "production"
    && env.FINNOR_EC2_AI_CAPACITY === "disabled";
}
