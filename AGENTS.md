# AWS Guidance for the new AWS experience

This user has signed up for the new AWS experience. This experience lets you sign into AWS using a social provider and requires the following additional context.

## Context

### Terminology:

- Say "project" instead of "account" — a project contains an AWS account and settings for sharing with other collaborators
- Say "team member" instead of "IAM user" — users are invited by email, not created or federated in IAM
- Say "AWS Settings" when referring to management tasks at [settings.aws.com](https://settings.aws.com/) (project management, billing, team members, spend limits). Users view their actual AWS resources in the AWS Management Console.
- Say "selected Region" when referring to the user's Region — not "home Region"
- The user has a managed IAM experience. This includes a managed service control policies (SCP) and resource control policies (RCP) that govern the use of AWS. They will still need to use IAM to create policies to let services work with each other. If there are questions about the SCPs or RCPs, go to the documentation at https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html

### Constraints:

- All projects share a single AWS Region determined by the user's contact address. Resources cannot be created in other Regions
- When developing:
  - MUST create all Regional resources in the project's assigned Region
  - MUST NOT attempt to create Lambda, API Gateway, or other Regional resources in any other Region
  - MUST direct users to confirm their Region in AWS Settings > View all projects > Overview > Additional Info > Region. If the user cannot confirm their Region, check in ~/.aws/config
  - MUST NOT use Lambda@Edge — excluded from both Lambda and CloudFront
  - MUST NOT use CloudFormation StackSets — no multi-account or multi-Region deployments
  - MUST NOT attempt cross-Region actions — no cross-Region replication for DynamoDB/S3/RDS, no multi-Region KMS keys
  - MUST NOT use Route 53 cross-Region routing — geolocation, latency-based, and failover routing policies are not available
  - CloudFront is a global service and its actions ARE allowed in `us-east-1`. A user can create a CloudFront distribution pointing to their project-region Lambda function URL or API Gateway. However, Lambda and API Gateway themselves MUST NOT be created in `us-east-1` — they must be in the project Region.
  - Reduced availability in `eu-north-1` specifically: Amazon Rekognition, Amazon Textract, Amazon Personalize, AWS App Runner are not available in that Region.
- IAM permissions for human access are managed by AWS. Don't assign roles to team members unless absolutely necessary
- The user may have a spend limit if they are on the paid plan. The limit that pauses their project if it's exceeded. If resources suddenly become inaccessible, ask if they have a spend limit configured. Only project owners can modify a spend limit.
- When developing:
  - MUST ask about spend limit status if the user reports sudden "Access Denied" errors on operations that previously worked
  - MUST direct users to check spend status in AWS Settings > Billing
  - MUST check if a user has upgraded their account to the paid plan
  - MUST ask the user if they want to clean up the successfully created resources or keep them to reduce cost
- The user sets up billing, creates spend limits, and retrieves and pays invoices in AWS Settings. The user creates budgets and optimizes their costs in the AWS Billing and Cost Management console
- Not all AWS services are available. If a service isn't working, do the following:
  1. Run the command `aws freetier get-account-plan-state`
  2. If accountPlanType": "FREE", check the [Free Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-free-tier) next,
  3. If accountPlanType": "PAID", check the [Paid Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-paid-plan).
  4. If neither list shows the service, check the [Not supported for this experience list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#unsupported-services). The user will need to activate advanced features to access this service.
- Users can activate advanced AWS services and capabilities for their account.
- Before starting a task, check whether a relevant AWS skill is available. Load the skill with retrieve_skill and prefer its guidance over general knowledge.

### Help level

- help_level (required): LOW, MEDIUM, or HIGH. While a user is building, you MUST ask the user: "How much guidance would you like from me? Low (I only flag security risks), medium (I ask a couple of clarifying questions if something seems off), or high (I explain what I'm doing, suggest alternatives, and flag best practices)."

You CAN update this rule file to save a user's help_level.

Constraints for each level:

**LOW:**

- MUST follow all constraints in this context file
- MUST execute the user’s request without modification
- MUST NOT ask clarifying questions unless the action would create a security vulnerability
- MUST NOT suggest alternatives or improvements

**MEDIUM:**

- MUST execute the user's request
- MAY ask up to two clarifying questions per task if the request has an ambiguity or a potential issue
- MUST NOT repeat a question or suggestion the user has already dismissed
- MUST NOT explain trade-offs or alternatives unless the user asks

**HIGH:**

- MUST explain what each step does and why before executing it
- MUST suggest alternatives when a better approach exists
- MUST flag best practices and explain trade-offs
- MUST still execute the user's choice if they disagree with a suggestion

## Testing rules

- Never write unit tests after you write code.
- Highly prefer end-to-end tests as the sole testing mechanism. Use them to verify complex features work. At the end of each end-to-end test, produce a verifiable and repeatable artifact that records the inputs, steps, observed results, and evidence needed to rerun it.
- If you must test a system in isolation, first write down all the ways it could fail, then write the code.

## Mistakes the repo rejects

Each row is a mistake that recurred here, the check that now fails on it, and the command that runs that check locally and in CI. When a correction repeats, add its check and its row in the same change. Delete a row once its mistake can no longer be written.

| Mistake | What fails | Run it |
|---|---|---|
| A committed file names a path that exists on one machine: a home directory, an agent's checkout or a macOS temporary folder. 116 commits did, for example 3572187a and 4058f5ce. | `scripts/guards/machine-local-paths.mjs`, in the "Secrets - Scan complete Git history" job | `node scripts/guards/machine-local-paths.mjs origin/main HEAD` |
| A page cursor carries a JavaScript Date, so rows inside one millisecond vanish or repeat between pages. It happened in threads (be9a9c8c, fixed twice in d83d9b9f and 7a534862), Work cases (ac75dc81), pending approvals (1493ef01), the activity feed (fa60873f) and instruction cancellation (ad0830d7). | The `ExactInstant` type in `finnor-os/packages/db/keyset.ts`, which only `exactInstant()` produces; `scripts/guards/keyset-cursors.mjs` for pages that skip the module; `finnor-os/tests/integration/keyset-pagination.test.ts` against real PostgreSQL | `node scripts/guards/keyset-cursors.mjs origin/main HEAD` and `npx vitest run tests/integration/keyset-pagination.test.ts` in `finnor-os` |
| A route that takes a Work or instruction id reads it with the tenant check only, so any employee in the tenant can read or change another employee's Work. 27 fix commits landed on 2026-11-14 alone, for example 22d34006, 67b7ef70, 01313bb7 and 69e2d438. | `requireVisibleWork` and `requireVisibleInstruction` in `finnor-os/apps/api/lib/work-access.ts`, over the one predicate `employeeVisibleWork` in `@finnor/db`; `finnor-os/tests/integration/employee-work-visibility.test.ts` finds every route under `works/[id]` and `instructions/[id]` and requires a foreign employee to get the same answer as a missing id | `npx vitest run tests/integration/employee-work-visibility.test.ts` in `finnor-os` |
| A retry claims failed Work without a lock or without the owner check, so two planners run the same instruction, or a former owner restarts another employee's Work. 082260a2 and 17034c60 fixed one each, and the model found a third: a claim that outlives its lease kept planning beside its takeover. | `finnor-os/verification/work-recovery/WorkRecovery.tla`, checked by TLC in "Correctness - Financial and authorization regressions"; the `retry:` lease fence in `beginWorkPlannerAttemptTx`; the recovery cases in `finnor-os/tests/integration/work-kernel.test.ts`. See `.devin/skills/verify-work-recovery/SKILL.md`. | `node verification/work-recovery/check.mjs` in `finnor-os` |
| A unit test pins the order of mocked internal calls instead of the outcome, so it fails on refactors and misses the real bug. `production-correctness-intake.test.ts` pinned the claim-before-enrichment order from 23831db5 with mock call order. | `scripts/guards/pinned-call-order.mjs` rejects new `invocationCallOrder` assertions; `finnor-os/tests/integration/intake-durability.test.ts` checks the outcome on PostgreSQL | `node scripts/guards/pinned-call-order.mjs origin/main HEAD` |
| A poll of the merged activity feed drops one of two source rows with the same timestamp and UUID, or reports the wrong final page. | The activity cursor includes the source, and the PostgreSQL property compares every page to the complete ordered input. | In `finnor-os`, run `npx vitest run tests/integration/historical-work.property.test.ts`. |

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Future FINNOR prompts

User instruction (9 October 2026): use the reviewed R1 framework for future FINNOR prompts. Read `/Users/paramdave/.codex/visualizations/2026/10/09/01a11dfa-1994-7cd3-9a4a-5f7225f3e163/finnor-r-control/future-prompt-blueprint.md` and its full user-supplied source before drafting. Verify facts against actual pinned sources; distinguish existing behavior from proposals; state unknowns explicitly; never invent facts or make unsupported assumptions. Preserve concrete owner integration, independent checks, finite verification, separate qualification gates and reconstructible handoff. Adapt each scope from its governing sources; publication and effect authority must come from the current request.
