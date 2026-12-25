# Virginia origin bootstrap

Use a standard Amazon Linux 2023 **ARM64** AMI in us-east-1, encrypted gp3, IMDSv2 required, a stable public address, and a security group allowing inbound TCP 80/443 but no SSH. Attach the instance profile from `../finnor-virginia-origin-role.yaml`. Its runtime permissions cover only the core API secrets and approved Bedrock models. Add individually scoped supplier or tenant access and customer-KMS key grants only when needed. The release stack's bucket policy grants the host separately scoped access to staged releases.

Run `bootstrap.sh <approved Compose vX.Y.Z> <its Linux aarch64 SHA-256>` as root over SSM. Provide these files through a reviewed artifact, not a mutable URL or unverified cloud-init. The profile can read specific object versions under `bootstrap/` in `finnor-virginia-bootstrap-<account>` if that transport is used. No secret value belongs in the artifact, userdata, or Compose env files. `bootstrap.sh` installs prerequisites and local files; it does not start the public application or change traffic. Caddy is installed as the pinned image when the proxy starts.

On an existing Amazon Linux 2023 host, install the `postgresql17` client package before staging. The protected activation and recovery command uses the restricted worker login in a read-only transaction to verify the rollback migration ledger independently of the candidate containers. Staging checks the host commands, the Docker daemon, and the containerized Caddy's private admin socket before it writes release artifacts.

### Start a verified baseline

1. Prepare the certified Linux ARM64 GHCR runtime and matching ARM64 standalone frontend artifact; make `server.js`, `.next/static` and `public` available in the standalone directory. Supply approved registry authentication out of band if required. Select immutable ARM64 image digests for the runtime, Node 22.22.3 and Caddy. Obtain the instance ID through IMDSv2 or SSM inventory.
2. Create root-only, nonsecret slot env files. Start the baseline using `docker compose -p finnor-baseline --env-file baseline.env -f /etc/finnor-release/compose.yaml up -d`. The slot env sets:
   - `FINNOR_RUNTIME_IMAGE`, `FINNOR_NODE_IMAGE`, `FINNOR_API_ENV`, `FINNOR_FRONTEND_ENV`, `FINNOR_FRONTEND_DIRECTORY`
   - `FINNOR_API_CONTAINER=finnor-recovery-api`, `FINNOR_FRONTEND_CONTAINER=finnor-recovery-frontend`, `FINNOR_API_PORT=13100`, `FINNOR_FRONTEND_PORT=13000`
   - `FINNOR_INSTANCE_ID`, `FINNOR_COMMIT_SHA`, `FINNOR_BUILD_ID`, `FINNOR_VERSION`, `FINNOR_RELEASE_SOURCE`. API deployment provenance includes the slot's container name; both API slots use the same instance-scoped heartbeat ID.
3. Set the API env file's release identity to the same values (including `FINNOR_ENVIRONMENT=production`), and set `NODE_ENV=production`, `AWS_REGION=us-east-1`, the canonical `SUPABASE_URL`, and the Bedrock IAM mode and model IDs from the contract. Use `SECRETS_PROVIDER=aws-secrets-manager` and a reference-only map, e.g. `FINNOR_SECRET_IDS={"DATABASE_URL":"finnor/prod/database-url","REDIS_URL":"finnor/prod/redis-url","SUPABASE_SERVICE_ROLE_KEY":"finnor/prod/supabase-service-role-key"}`. The API fetches these at initialization using the instance role, not an AWS access key. Include only provisioned secrets. Supply the frontend's public Supabase URL/key and realtime URL through its env file and the appropriate build-time equivalents when packaging it. Compose sends the frontend API proxy to the corresponding loopback API, not to an independently switched route.
4. Provide the **verified** baseline realtime listener on `127.0.0.1:18090`. The listener may front an approved private or ALB upstream through a local adapter, or be an independently prepared realtime worker. That service and the four healthy worker heartbeats are separate prerequisites; this web bootstrap does not provision them. All locally started backends must listen only on loopback. Write the active slot JSON with `commitSha`, `migrationHead`, `api: "127.0.0.1:13100"`, `frontend: "127.0.0.1:13000"` and `realtime: "127.0.0.1:18090"`. Values and keys are slot metadata, not credentials.
5. Run `python3 /etc/finnor-release/control.py init-caddy baseline.json` once, then start the proxy using `docker compose -p finnor-proxy --env-file proxy.env -f /etc/finnor-release/proxy.yaml up -d`; `proxy.env` sets `FINNOR_CADDY_IMAGE` to the certified Caddy image reference. Preserve the Caddy volumes across reloads; startup resumes the last saved routing state. The Caddy admin listener is a Unix socket under a root-only directory, never a TCP port.

### Prepare a release without switching traffic

AI-enabled activation starts a loopback realtime gateway and one certified worker for each class after the
candidate API proves its database, ledger ACL, managed secrets, and model routes. HEAVY stays resident at
concurrency 1; the staging drain mode is unchanged. The previous slot keeps separate API, web, and realtime
listeners; its workers, if any, stop before the candidate workers start and restart on rollback. The one-time
transition for `f572d3e1` accepts only its expected compiled-head mismatch, with independent proof of the exact
ACL migration and read-only runtime ledger access.

On the t4g.xlarge, the read-only host snapshot reported 15.40 GiB usable and 12.90 GiB available, including the
live and retained bootstrap slots, Redis, Caddy, and OS. Of the 2.50 GiB already unavailable, the live API and
web used 372 and 99 MiB; the retained bootstrap API and web used 381 and 147 MiB; both disabled realtime
listeners, Redis, and Caddy used about 43 MiB combined. The candidate caps are 1.50 GiB API, 0.50 GiB web,
0.50 GiB realtime, and 1/2/1/4 GiB for REALTIME/INTERACTIVE/BACKGROUND/HEAVY. Those limits total 10.50 GiB,
giving a snapshot-based dual-slot peak budget of 13.00 GiB and 2.40 GiB headroom, not a measured load peak.
Activation refuses to start the candidate unless current MemAvailable is at least 12.00 GiB after stopping any
previous workers (10.50 GiB candidate limits plus 1.50 GiB reserve). If this check fails, a routine release may stop the
idle fallback from the last deployment. It must match the prior activation record, have distinct registered
listeners, no running workers and no connected clients. The serving API, frontend and realtime listeners
remain available for rollback. Activation checks the full memory requirement again. On a failed switch
with the previous route confirmed, it restarts the parked containers. No standby volumes or images are deleted.

To smoke-test Mantle locally, inject `FINNOR_BEDROCK_MANTLE_API_KEY` through the environment and, from
`finnor-os`, run the following with an approved non-sensitive prompt. This does not print the key or model text:

```sh
FINNOR_LLM_TRANSPORT=bedrock-mantle node --import=tsx --input-type=module -e '
  import { resolveProviderForPurpose } from "./packages/tools/src/llm.ts";
  try {
    const answer = await resolveProviderForPurpose("answer").complete({ system: "", user: "say ok" });
    if (answer.replace(/[\p{P}\s]/gu, "").toLowerCase() !== "ok") throw new Error();
    console.log("Mantle smoke passed");
  } catch {
    console.error("Mantle smoke failed");
    process.exitCode = 1;
  }
'
```

When the reviewed production contract declares `release.ec2AiCapacity: disabled`, the protected activation
document prepares the slots automatically after migration. It adopts only the pinned bootstrap revision
listed in `release.ec2BootstrapRollbackSha`, captures its live API checks at the required schema head, and
replaces the known Caddy realtime 503 placeholder with an independently verified loopback listener. The
listener reports HTTP 503 (`no_upstream`) with slot provenance; it does not run worker jobs or pretend that
realtime is available. The conditional Caddy update leaves unrelated routes and HTTPS redirects intact.
Candidate services use the staged standalone frontend and the certified ARM64 runtime digest. Activation
still verifies both slots and restores the previous frontend and realtime routes on a failed public readback.
An updated activation document must be installed and pinned before dispatching the first release using it.

With no such declaration, use the full-capacity preparation below.

Before starting any candidate workers, run `python3 /etc/finnor-release/control.py capture-readiness baseline.json` against the healthy baseline. After the guarded staging job, bind the candidate frontend to the verified `/var/lib/finnor-release/frontend-slots/<commit>-<frontend-sha>/standalone`. The frontend uses UID 0 with all capabilities dropped, a read-only asset mount, and no privilege escalation so it can read the private root-owned staged tree without changing its certified modes. Start a second Compose project with new API and frontend container names and different loopback ports (e.g. 23100 and 23000), and wire a distinct candidate realtime listener (e.g. 28090). All three candidate origins must report the certified commit, source `github-actions`, build ID `finnor-<12-character SHA>`, and version `0.1.0+<12-character SHA>`. The JSON for each slot must describe what is actually listening.

Run `python3 /etc/finnor-release/control.py prepare baseline.json candidate.json --frontend-sha <sha> --web-sha <sha> --image-digest sha256:<digest> --image-id sha256:<id> --api-container <candidate-container>` using the certified workflow outputs. This writes the root-only activation control file; it does not modify Caddy routes. The existing guarded SSM activation independently verifies the bundle, running image, migrations, worker readiness, and public readbacks and handles route rollback. Poll `/api/health` for liveness during handoff, not `/api/ready`: the readiness probe writes the shared API heartbeat. Capture baseline readiness first, then let activation probe the candidate without a competing baseline readiness probe.

On a replacement host a verified baseline handoff is still manual. The normal staging script checks the **public** frontend's EC2 provenance before writing to the new origin. Test local provenance and TLS, and coordinate the DNS handoff with the owner; do not point DNS at an unprepared host or bypass the stage check.

### Supplier origins on the existing host

The protected staging job publishes both synthetic supplier roles before the runtime build. It verifies the candidate pair over HTTPS, switches only the supplier routes, then repeats the checks through the default routes. It requires a matching staging receipt before web activation. A failed probe requests rollback. If CI is interrupted during promotion, inspect the live routes and the root-only supplier rollback record before retrying. A successful web rollback does not itself revert a separately certified supplier pair.

- Point supplier-canary.finnorai.com and supplier-auth.finnorai.com at the existing IPv4 origin. Keep the main and realtime records unchanged. Caddy manages HTTPS. Check that no unrelated route already owns either host.
- Configure three independent, randomly generated 32-byte lowercase hex production secrets named FINNOR_SUPPLIER_APP_ACCESS, FINNOR_SUPPLIER_AUTH_ACCESS and FINNOR_SUPPLIER_PASSWORD. Never log the credentials. Systems Manager receives only their SHA-256 digests. Send each role's access key only to its own origin in X-Finnor-Supplier-Access. The synthetic login is supplier@canary.invalid.
- Install the reviewed stage document as a new version through the managed release stack. Verify its content and pin FINNOR_EC2_STAGE_DOCUMENT_VERSION. Keep the prior version for rollback. The controller checksum in that document must match supplier.py. No activation document, IAM expansion, extra instance or open inbound port is needed.
- The systemd sockets use Caddy's existing private directory. Dynamic users receive per-role credentials. The processes have private networks, a 128 MiB memory ceiling and a 20% CPU quota each, and close after 60 idle seconds. Caddy keeps the last working pair reachable while the candidate is tested. The previous slot is retained for rollback.
- Confirm the signed commit, build, source, migration head, cutover protocol, role, deployment slot and protected login journey on both routes. Keep release, runtime, traffic and tenant checks enabled. Never use a production tenant as a staging fixture.

### Recovering from the packet revision migration

The December 8 image cannot write revision-bound votes after migration 0213. Its readiness response is a failure. Never designate that image as the rollback release. For this single transition, the activation owner uses the certified frontend and ARM64 runtime from [the previous protected run](https://github.com/parammm390/finnor-ai/actions/runs/49606953580) as a separate standby.

The host verifies the standby tree, image and live dependency checks before it changes any routes. It runs only one set of workers at a time. Both standby and candidate must independently reach HTTP 200 with the required schema. The Caddy transaction records the displaced listeners separately, switches both routes together and targets the qualified standby if public verification fails. The next ordinary release uses the standard two-slot path.

If a rehearsal stops before traffic changes, check the active Caddy destinations and worker identities before retrying. An existing standby record blocks a fresh rehearsal. Retain the registered standby and its frontend until a subsequent release has a verified replacement. Never edit the migration ledger or a readiness receipt to force a promotion.

### Restoring external tools after an account migration

The EC2 release selects tools explicitly in `enabledTools`. Run
`python3 -B infra/aws/finnor-virginia-origin/check-tools.py` with the project's AWS profile.
It compares the pinned account and Virginia secret version metadata. It never requests values.
The command fails if a selected reference lacks a current version. Metadata alone cannot prove access.

The Virginia worker reads keys listed in `toolParameterVersions` from Standard SecureString parameters under `/finnor/prod/tools/`. Parameter names use lowercase words separated by hyphens. Pin the exact numeric version in each release. Stage and verify a new value before advancing its pin, then restart the workers through the release workflow. Workers cache the pinned version for their lifetime. Keep previous versions available for rollback. The Steel organization key requires the pinned project ID. The production search route uses Parallel, with Firecrawl for source retrieval.

1. Rotate lost credentials at each provider. Revoke old credentials even if the old AWS account is inaccessible. Store each replacement under the exact Virginia name printed by the check. Give the origin role read access only to the approved secret ARNs. The shared instance role is a host boundary. Process-specific mappings limit routine exposure but do not isolate a compromised host.
2. Select only approved names under `release.deliveryProfiles.ec2.enabledTools` in the production contract. Use `exa` for discovery, `firecrawl` for snapshots, `embeddings` for semantic retrieval and `steel` for governed browser reads. Review data sharing separately for each service. Tenant browser access still needs an authorized profile.
3. For heavy jobs choose `pageindex`, `parallel`, `modal`, `gepa`, `shinka` or `nango`. Verify the Modal app and image in the replacement account. Shinka requires Modal. Recurring monitoring requires both `parallel` and `parallel_monitors`. Candidate activation requires both `gepa` and `gepa_candidates`. Tracing requires a separate `langfuse` opt-in. Keep Nango's public catalog read-only. Never enroll a private source through a public test connection.
4. Check metadata again, deploy through the normal release workflow, then verify worker readiness and one authorized sandbox receipt per tool. PageIndex has separate daily tenant limits for indexing and per-document questions. One question across three documents needs three available chats before the first dispatch. Submission caps do not limit total invoices.
5. Before removal, stop new work and reconcile remote jobs, subscriptions and open sessions while their credentials still work. Remove the opt-in, verify the new worker fleet, then revoke access. Retain credentials for a required rollback until it is retired.

A Microsoft 365 connection needs its own approved tenant, consent and scoped sources. A supplier credit or seller submission also requires an identified business system, approval and independent confirmation. A browser read, CRM note or test receipt cannot establish payment or delivery.
