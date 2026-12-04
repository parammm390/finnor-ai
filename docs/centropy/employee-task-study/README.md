# EmployeeDesk verification handoff

The starting revision is `dca4921324fe138b5f44bdf81a7ac208d624aef4` with tree `0cf2b303f19d0cb2daf551be21030f0c88c0f43b`. The registered cases follow the four journeys in the request. The change uses the existing EmployeeDesk Work projection, source authority, governed review, Investigation and Artifact Canvas.

- Open the assigned brief from the signed workspace. The brief places the exact pending step and next reviewer first. The reviewer gets a direct link when the action is available in their Investigation.
- Open the cited source version or compare it with the latest version recorded on the Work. Source bytes require the existing source authority and matching Work, version and content hash. The UI labels a source version current after checking the source owner. Version identifiers remain available in the brief when content is outside the reader’s scope.
- Reopen an authorized Investigation at the selected Work. A saved draft linked as a result of that Work opens at its exact version. Reload reads the Work and artifact again. The owner role is still required for the institutional Investigation surface.
- Review, confirmation and any disposition remain in the governed action flow. The desk has read-only links.

## Repeat the browser checks

Install the repository’s pinned root and backend dependencies with Node 22. Use separate terminals for the fixture, the frontend and Playwright. The fixture binds PostgreSQL, Auth and API to loopback. It uses a disposable issuer, production route handlers and a database session under `finnor_app`. The browser starts at the normal Centropy login. The run includes seeded PostgreSQL records and canonical artifact creation. It exercises reads of those records.

Start the fixture from the repository root.

```sh
(cd finnor-os && node --import tsx scripts/centropy/employee-desk-fixture.mts ../test-results/employee-desk-fixture)
```

Start the frontend from the repository root.

```sh
NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_FINNOR_AUTH_PROVIDER=supabase \
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:4592 NEXT_PUBLIC_SUPABASE_ANON_KEY=disposable-auth-key \
FINNOR_OS_API_URL=http://127.0.0.1:4591 npm run dev -- --hostname 127.0.0.1 --port 4590
```

Wait for the fixture answer key and Next readiness. The warm comparison starts with the login, landing, desk, brief and Investigation routes compiled. Use installed Playwright Chromium or set `CENTROPY_DESK_CHROME_CHANNEL=chrome` for installed Chrome.

```sh
PLAYWRIGHT_BASE_URL=http://127.0.0.1:4590 \
CENTROPY_DESK_FIXTURE=test-results/employee-desk-fixture/answer-key.json \
PLAYWRIGHT_OUTPUT_DIR=test-results/employee-desk-candidate-final \
npx playwright test e2e/centropy-employee-desk.spec.ts --project=desktop-chromium --project=mobile-375 --workers=1
```

For the paired frontend baseline, start a separate frontend checkout at the pinned revision with the same frontend command and port. Keep the same disposable owner records and API running. Run the same Playwright command from the candidate checkout with `CENTROPY_DESK_BASELINE=1` and `PLAYWRIGHT_OUTPUT_DIR=test-results/employee-desk-baseline`. The baseline exercises the routes available to its UI. It never calls the added Work or exhibit selection parameters. Use `npx playwright show-trace <trace.zip>` to replay a result. Each test output directory also contains a transcript, screenshots and exact readbacks.

## Observed employee time

Use the [operator task cards and scoring protocol](operator-protocol.md) with the [paired transcript sheet](operator-transcripts.tsv). The fixture supports separate reviewer identities for the two operator slots. The [registered checks](verification-plan.json) describe the independent acceptance predicates. The 100× human time and avoidable-interaction targets require observed pairs on equivalent tasks. Scripted evidence covers interaction behavior and exact correctness checks.
