# ADR-0016: Atomic deploy rail and IaC (Terraform), scale-to-zero only

**Status:** Accepted (rail set, owner, 2026-10-03) · **Date:** 2026-10-03

## Problem
We need a single, repeatable release path with atomic cut-over and instant rollback across Cloud Run and Vercel. It must enforce, mechanically, the owner's hard rule: **never provision always-on resources**.

## IaC layout (Terraform 1.5.7, pinned)
```
infra/terraform/
  bootstrap/   # one-time: GCS state bucket (versioned), Workload Identity Federation for GitHub, deploy SA
  modules/     # cloud_run_service, cloud_run_job, secret (container only), artifact_registry
  envs/prod/   # composes modules; remote state in GCS
  policy/      # plan guard (see below)
```
- **Providers [V]:**
  - `hashicorp/google` 8.x: `cloud_run_v2_service`/`_job`, `artifact_registry_repository`, `secret_manager_secret`, WIF
  - `kislerdm/neon` 0.18: `neon_project`, `neon_branch`
  - `upstash/upstash` 2.1: `upstash_redis_database`, plus QStash schedule and topic resources
  - The Vercel Terraform provider is **not adopted** (unverified). Vercel projects are managed by CLI.
- **Import, don't recreate:** the existing Neon project `fact-checker-ke` and Upstash database `fact-checker-ke` are brought under state with `terraform import`.
- **Secrets:** Terraform creates secret *containers* and IAM bindings only. **Secret values never enter Terraform state.** Values are added with `gcloud secrets versions add` from stdin, which is the established no-echo runbook.
- **Least privilege:**
  - the API service account gets `secretAccessor` on its own secrets
  - the pipeline service account likewise
  - only the QStash-signed path can invoke the pipeline: ingress is internal plus a public URL with signature verification. The exact ingress mode is chosen at implementation.

## Scale-to-zero policy as code (blocking)
`policy/plan-guard.sh` runs on `terraform show -json plan.out` and **fails the rail** if the plan contains any of:
- `google_cloud_run_v2_service` with `scaling.min_instance_count > 0`
- a Cloud Run setting of "CPU always allocated" (`cpu_idle = false`)
- `google_compute_instance`, `google_compute_router_nat`, `google_compute_address` (unattached EIP equivalent)
- `google_sql_database_instance`, `google_redis_instance` (Memorystore), `google_vpc_access_connector`
- any `google_container_cluster`

It also reports the estimated monthly delta. A GCP **billing budget** with alerts at $1, $5 and $10 is part of `envs/prod`.

## The rail: atomic, ordered, reversible
```mermaid
flowchart LR
  A[moon ci green] --> B[build images via moon docker<br/>push by DIGEST]
  B --> C[terraform plan + plan-guard]
  C --> D[migrate job:<br/>EXPAND-only migrations]
  D --> E[deploy new revisions<br/>--no-traffic, tag=candidate]
  E --> F{smoke candidate URL<br/>healthz, submit, SSE}
  F -- pass --> G[shift 100% traffic<br/>to candidate]
  F -- fail --> R[stop: traffic stays on<br/>previous revision]
  G --> H[vercel build --prod<br/>deploy --prebuilt]
  H --> I{smoke preview URL}
  I -- pass --> J[vercel promote]
  I -- fail --> R2[stop: prod alias unchanged]
```
- **Atomicity:**
  - Cloud Run: deploy `--no-traffic` plus a tag, then `update-traffic` **[V]**. Rollback is re-pointing traffic to the previous revision, with no rebuild.
  - Vercel: deploy without assigning the production alias, smoke-test, then `vercel promote` **[V: promote/rollback]**. The exact flag to stage a prod build without the domain **[to verify at implementation]**.
- **Migrations use expand and contract.** A release may only *add*: nullable or defaulted columns, new tables, new enum values. Destructive changes (drop, rename, `NOT NULL` on existing data) ship in a *later* release, once no deployed revision reads the old shape. CI checks drizzle migration SQL for `DROP`, `RENAME` and `ALTER … SET NOT NULL` and requires a `-- contract:` marker plus an ADR reference.
- **Order:** backend before frontend. New API revisions must accept the previous web and mobile clients (additive API changes only, with `/v1` stability).
- **Where it runs:** `moon run infra:release` (one script, the same steps everywhere). It runs locally while GitHub Actions is billing-locked, then in Actions using WIF (no long-lived keys).
- **Images are referenced by digest**, never `:latest`, so Terraform state records exactly what is live.

## Trade-offs accepted
- Two deploy targets.
- Manual promotion on Vercel Hobby (one-step rollback only **[V]**).
- Expand and contract doubles migration work for destructive changes.

## Irreversible / hard to undo
- Terraform-importing the live Neon project: a mistaken `destroy` would delete data. Set `prevent_destroy` on Neon and Upstash resources.
- Neon point-in-time restore exists, but don't rely on it as a plan.

## Review trigger
Revisit if Actions is restored (move the rail to CI), on the first failed promotion (post-mortem the rail), or when a second environment (staging) is justified.

## Acceptance tests
| ID | Behaviour | Status |
|---|---|---|
| AT-0016-1 | plan-guard fails a plan with `min_instance_count = 1` and passes the real prod plan | GREEN |
| AT-0016-2 | After the rail, `gcloud run services describe` shows min=0 on every service | RED (deferred — `enable_services=false`, no images pushed) |
| AT-0016-3 | A failed candidate smoke leaves 100% traffic on the previous revision (forced-failure drill) | RED (deferred — same as AT-0016-2; `release.sh` Step F implements the abort path, untested against a live service) |
| AT-0016-4 | A migration containing `DROP COLUMN` without a `-- contract:` marker fails CI | GREEN |
| AT-0016-5 | `terraform plan` on an unchanged tree reports no changes (state matches the imported Neon/Upstash) | GREEN |
| AT-0016-6 | No secret value appears in `terraform show -json` output (grep check) | GREEN (see incident note below — this AT is what caught a real leak) |
| AT-0016-1b | The plan-guard rejects `google_compute_global_forwarding_rule`, `url_map` and `backend_service` (global load-balancer resources, which are always-on). | GREEN |
| AT-0016-7 | `healthz` doesn't touch the DB. The sweeper interval is at least 60 minutes. A 24h idle soak shows Neon suspended. | RED (deferred — application-layer, wave-2) |
| AT-0016-8 | The WIF provider condition pins `repository_owner` and `ref == refs/heads/main`, and a fork-PR workflow can't mint a token. GitHub push protection is on. | GREEN (condition verified via `gcloud iam workload-identity-pools providers describe`; GitHub push protection itself is out of this change's scope — ADR-0013) |

## Red-team amendments (2026-10-03)

Source: fact_checker_ke ADR set red-team report, Section D #4 (blocker severity, Terraform wave).

- **Neon wake budget.** Nothing that touches the DB — healthz, uptime pings, or a sub-hourly sweeper — may run more often than Neon's 5-minute idle-suspend window, or the DB never scales to zero (red-team C-4: at a 5-minute cadence, 0.25 CU × 730h ≈ 182 CU-h, above the 100 CU-h free limit). `healthz` must not touch the DB; the ADR-0017 sweeper interval is at least 60 minutes (see ADR-0017 amendments). `prevent_destroy` on Neon/Upstash resources (already decided above) stands unchanged.
- **Plan-guard extended to global load-balancer resources** (`google_compute_global_forwarding_rule`, `url_map`, `backend_service`), closing the gap where a Cloud Run custom-domain fallback in `africa-south1` (if global LB is needed because regional domain mapping isn't supported there — unverified, red-team C-16 `[I-ext]`) would slip an always-on ~$18/mo resource past the existing guard list.
- **WIF condition pinned** to `repository_owner` and `ref == refs/heads/main`, so a fork-PR workflow (`pull_request_target` or a loose WIF condition) cannot mint deploy credentials once GitHub Actions billing is restored and the repo is public (red-team C-12). GitHub push protection must be on before the repo goes public (see ADR-0013 amendments).

## Implementation notes (2026-10-03)

**Layout delivered exactly as specified:** `infra/terraform/{bootstrap,modules,envs/prod,policy}`, `scripts/release/release.sh`, `scripts/release/migration-lint.sh`, `scripts/at/at-0016.sh`.

### Applied-resource inventory (real `terraform apply`, project `master-crossing-435409-r1`)

**bootstrap/** (local state, `infra/terraform/bootstrap/terraform.tfstate`, gitignored):
- `google_storage_bucket.tfstate` — `gs://fact-checker-ke-tfstate`, region **europe-west1** (not africa-south1 — see `variables.tf`'s `state_bucket_region` doc comment: Tier-1 pricing + co-located with Neon/Upstash's eu-central-1; state-bucket region is decoupled from Cloud Run's region by design), versioned, `prevent_destroy`.
- `google_iam_workload_identity_pool.github` + `google_iam_workload_identity_pool_provider.github` — attribute condition pins `repository_owner == "ericgitangu"`, `repository == "ericgitangu/fact_checker_ke"`, `ref == "refs/heads/main"` (verified empirically via `gcloud iam workload-identity-pools providers describe` — AT-0016-8 GREEN).
- `google_service_account.deploy` (`fact-checker-ke-deploy@...`) + `google_service_account_iam_member.deploy_wif_binding` (dormant — WIF unused while Actions is billing-locked, per ADR).

**envs/prod/** (GCS remote state, `gs://fact-checker-ke-tfstate/envs/prod/default.tfstate`):
- `module.artifact_registry` → `fact-checker-ke` Docker repo, `africa-south1` (same region as Cloud Run, per task scope).
- `google_service_account.{api,pipeline,migrate}_runtime` (ids shortened to `fcke-*-runtime` — the `fact-checker-ke-*-runtime` form exceeds IAM's 30-char `account_id` cap for `pipeline` and `migrate`, found via `terraform validate` against the real schema).
- `google_project_iam_member.deploy_artifact_registry_writer`, 3× `google_service_account_iam_member.deploy_act_as_*_runtime` (serviceAccountUser, scoped to exactly the 3 runtime SAs — least privilege as specified; the two `run.admin`-on-service bindings are defined in the same file but `count`-gated behind `enable_services`, since there's no Cloud Run resource to scope them to yet).
- 4× `module.secret_*` → **imported** (not created) the four pre-existing `fact-checker-ke-{database-url,database-url-direct,upstash-redis-rest-url,upstash-redis-rest-token}` secret containers, plus per-secret `secretAccessor` IAM bindings scoped to exactly the runtime SA(s) that need each one (api+pipeline on `database-url` and both Upstash secrets; migrate-only on `database-url-direct`). No secret *version* resource exists anywhere — confirmed empty by AT-0016-6.
- `google_billing_budget.prod` — thresholds at 10%/50%/100% of a $10 budget (i.e. the $1/$5/$10 the task asked for), scoped to this project only, notifying `developer.ericgitangu@gmail.com` via `google_monitoring_notification_channel.email`.
- `google_monitoring_alert_policy.cloud_run_5xx` — defined but `count`-gated behind `enable_services` (no Cloud Run revisions to alert on yet).
- **Neon:** scaffolded (`modules/neon`), **not applied** — `enable_neon_import` stays `false`. [MANUAL] blocker below.
- **Upstash:** imported once to verify the path works, then **deliberately un-imported** — see the incident note immediately below. `enable_upstash_import` stays `false` going forward.

`terraform plan` after the apply reports **"No changes. Your infrastructure matches the configuration."** (AT-0016-5 GREEN, run twice, 2026-10-03).

### Incident: Upstash secret value briefly in Terraform state (found and fixed this session)

AT-0016-6's own grep check (run manually before trusting the script) caught this: importing the real `upstash_redis_database` resource via the `upstash/upstash` 2.1 provider pulls `password`, `rest_token` and `read_only_rest_token` into the resource's state representation **in plaintext** — there is no container/version split the way `modules/secret` (GCP Secret Manager) has, so this directly violates ADR-0016's "secret values never enter Terraform state" rule.

**Remediation performed, in order:**
1. `terraform state rm 'module.upstash.upstash_redis_database.this[0]'` — removed from current state immediately.
2. Because `gs://fact-checker-ke-tfstate` is versioned (by design, for state rollback), the secret also existed in **9 older object versions** of `envs/prod/default.tfstate`. All 9 were deleted with `gcloud storage rm gs://.../default.tfstate#<generation>`, leaving only the current (clean) version.
3. Deleted the local `state.json` scratch file that had briefly held the same plaintext value.
4. `modules/upstash/main.tf` and `envs/prod/variables.tf` now carry a prominent doc comment: `enable_upstash_import` defaults to `false` and **should stay false** in normal operation. Upstash is managed out-of-band (CLI/console) going forward, exactly like secret *values* already are.

**Action item for the owner (flagged, not silently handled): rotate the `fact-checker-ke` Upstash Redis password/REST tokens** (console.upstash.com) out of caution — the value was plaintext-readable (to any principal with read access to the state bucket) for roughly the 10 minutes between the import and the cleanup above. This is exactly the ADR-0022 "credential leak" runbook scenario; no runbook exists yet to point at (ADR-0022 is itself only Proposed), which is a second, smaller gap this incident surfaces.

### [MANUAL] items

1. **Neon API key.** `neonctl` has no subcommand to mint a Neon *personal API key* non-interactively (confirmed: `neonctl --help` lists auth/me/orgs/projects/branches/databases/roles/operations/connection-string/set-context/init/completion — no `api-key` or equivalent). Generate one at `https://console.neon.tech/app/settings/api-keys`, export as `TF_VAR_neon_api_key`, then set `enable_neon_import=true` and run `terraform import` for `neon_project.this[0]` and both `neon_branch` resources (exact commands in `envs/prod/imports.tf`'s doc comment). Until then, `modules/neon` is fully scaffolded and `terraform plan` succeeds with a placeholder credential (a real empty string is rejected by the provider's own `Configure()` — see `variables.tf`'s `neon_api_key` doc comment).
2. **Upstash: intentionally left unmanaged** — see the incident note above. Not a blocked step; a deliberate decision not to re-attempt it until the upstash provider offers a way to import without exposing the password/rest_token (checked the 2.1 docs available this session; no such option exists today).
3. **GitHub push protection / public repo.** Out of this change's file ownership (ADR-0013 territory) — the WIF condition (AT-0016-8) is in place and verified, but is only as strong as push protection being on before the repo goes public.
4. **Billing budget — turned out NOT to need a manual fallback.** The task anticipated a possible `billing.budgets` permission gap; verified empirically that `developer.ericgitangu@gmail.com` already has it (`gcloud billing budgets list` succeeded pre-apply), so `google_billing_budget.prod` applied cleanly. The one real snag was unrelated: `billingbudgets.googleapis.com` needed an explicit quota project (`billing_project` + `user_project_override = true` on the `google` provider) because this session's default ADC quota project pointed at an unrelated GCP project — fixed in `envs/prod/versions.tf`.

### Deviations from the brief (each justified at the point of deviation in-code)

- **Terraform `import {}` blocks don't support `for_each`/`count` on 1.5.7** (that landed in 1.11) — empirically hit at `terraform init`. Declarative conditional imports were replaced with documented imperative `terraform import <addr> <id>` commands (`envs/prod/imports.tf`), run once per resource. This is a mechanism change only; the "import, don't recreate" outcome is unchanged and was exercised for real on all 4 secrets (and briefly, then reverted, on Upstash).
- **`moon run infra:release` doesn't exist.** `.moon/workspace.yml`'s project globs are `apps/*`, `packages/*`, `services/*` only; `infra/` isn't matched, and editing that file is out of this change's ownership. `scripts/release/release.sh` is the actual entrypoint; it is what the ADR's mermaid diagram's "where it runs" line refers to until/unless `infra/` is added to the workspace glob by whoever owns `.moon/workspace.yml`.
- **`kislerdm/neon`'s `neon_project` resource has no `default_endpoint_settings` block** in the installed 0.18.0 schema (found via `terraform validate`, not assumed from docs) — the module no longer tries to pin the observed 0.25/0.25 autoscaling CU values; see `modules/neon/main.tf`'s doc comment.
- **Both non-GCP providers (`kislerdm/neon`, `upstash/upstash`) require their credential arguments explicit on the `provider` block** — neither auto-reads an env var the way `hashicorp/google` does for ADC. Wired as Terraform variables (`neon_api_key`, `upstash_email`, `upstash_api_key`) sourced from `TF_VAR_*`, not hardcoded.

### Tech debt surfaced (not fixed in this change, flagged per the project's "no silent tech debt" rule)

- **ADR-0022 (observability) is still Proposed, not Accepted** — this change implements the parts of it ADR-0016 explicitly asked for (budget alert, a Cloud Run 5xx placeholder alert, gated behind `enable_services`), but QStash/Neon/Upstash quota alerts, DLQ-depth alerts, outbox-lag alerts and the credential-leak runbook all remain open, and the incident above shows the runbook gap isn't hypothetical.
- **`google_cloud_run_v2_service_iam_member.public_invoker`** in `modules/cloud_run_service` grants `roles/run.invoker` to `allUsers` when `allow_unauthenticated=true` (the default) — correct per ADR-0015 for a public API, but worth a second look once auth (ADR-0020) exists, so a future reviewer doesn't assume it was an oversight.
- **Upstash database import path is now a dead end** given the provider's state-leak behaviour — if lifecycle tracking (not just `prevent_destroy`) of the Upstash resource is ever required, it needs either an upstream provider fix or a wrapper (e.g. a null_resource driving the Upstash CLI) that keeps the credential out of state; not attempted here as it was out of scope.

### Commits
See the commit log for this change (conventional commits, no AI attribution per repo convention).
