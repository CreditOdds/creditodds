# CreditOdds Project Notes

## Git Workflow

- **Always create a new branch** when making changes to the project
- Do not commit directly to main
- Create a PR for code review before merging

## Project Structure

- `apps/api/` - AWS SAM Lambda backend
- `apps/web-next/` - Next.js frontend
- `data/cards/` - YAML card definitions

## Networking & Database Access

- All backend Lambdas (this repo's `CreditCardOddsAPI` stack and the separate
  `CreditOddsSocialPostingService` stack) attach to the **shared us-east-1
  default VPC `vpc-0cc30471`** — subnets `subnet-38dcb136` / `subnet-7a936d4b`,
  security group `sg-d83c41e6`. These are the defaults on the `VpcPrivateSubnetIds`
  and `VpcLambdaSecurityGroupId` params in `apps/api/template.yml`.
- **There is no dedicated VPC and no NAT gateway.** Database access works
  because `sg-d83c41e6` is the VPC's default SG and carries a self-referencing
  all-traffic rule, so Lambdas reach the cluster privately inside the VPC.
  Nothing depends on a fixed egress IP. (The old `creditodds-network` stack in
  us-east-2 and its NAT Elastic IP `3.13.85.124` were deleted and released on
  2026-07-09 during the us-east-1 migration. `VpcPrivateSubnetIds` is a legacy
  name from that era; the current subnets are default-VPC subnets, not private
  NAT-routed ones.)
- **Outbound internet from the Lambdas works via a NAT *instance*** (not a
  gateway): the Lambda subnets' route tables send `0.0.0.0/0` to EC2 instance
  `i-0e8173934fd04cf85` in the shared VPC. This is what lets VPC-attached
  Lambdas call Google (token verification, Places), GitHub, Brevo, etc. If
  outbound calls from Lambdas ever start timing out, check that instance
  before debugging application code — it is shared infrastructure this repo
  does not manage.
- The database (`database-3` cluster, us-east-1) is shared with other apps.
  CreditOdds connects as the schema-scoped user `creditodds_app` (grants on
  `creditodds.*` only). Never use the cluster `admin` user. The credential lives
  in SSM Parameter Store **us-east-1**: `/creditodds/db/{host,database,username,password}`.
  A stale duplicate set still sits in us-east-2 from before the migration; ignore it.
- **Local SQL access is possible but fragile.** `database-3-instance-1` is
  `PubliclyAccessible: true`, and `sg-d83c41e6` has a single TCP 3306 ingress
  pinned to one `/32` (see the rule's description). That covers one machine on
  one IP, so it stops working silently whenever that IP changes and it never
  works from CI or any other host. For anything that must be reproducible,
  including migrations, use the `RunMigrationHandler` Lambda path.
  Check the current rule with:
  `aws ec2 describe-security-groups --region us-east-1 --group-ids sg-d83c41e6`

## Deployment

- Backend: `cd apps/api && sam build && sam deploy`
- Frontend: AWS Amplify, triggered by webhook. Amplify native auto-build is
  disabled (`enableAutoBuild=false`) so each merge builds exactly once.
  Code pushes to `main` fire the webhook via `.github/workflows/deploy-frontend.yml`;
  card/best/article/news data pushes fire it from their own `build-*.yml`
  workflow after syncing JSON to S3.
- Cards data: Run `npm run build:cards` from the repo root to rebuild cards.json

### Backend CI/CD: GitHub Actions (`deploy-api.yml`)

Backend deploys run through `.github/workflows/deploy-api.yml`: any push to
`main` that touches `apps/api/**` runs `sam build && sam deploy` on a GitHub
Actions runner — one deploy per merge, mirroring `deploy-frontend.yml`. It
also exposes a `workflow_dispatch` button for manual runs.

- **Auth**: GitHub OIDC (no stored keys), assuming the IAM role
  `GitHubActions-CreditOdds-Deploy` — trust scoped to this repo's `main`
  ref; currently carries `AdministratorAccess` (a SAM deploy that manages
  IAM/Lambda/API Gateway needs broad rights; tighten later via a
  CloudFormation service role if desired).
- **Parameters**: `sam deploy` is invoked with explicit `--stack-name`,
  `--s3-bucket`, etc. because `apps/api/samconfig.toml` is gitignored.
  Those flags carry no secrets — the stack's existing NoEcho values
  (DB creds, `IpHashPepper`, `GooglePlacesApiKey`) are reused automatically.

GitHub Actions runs against the actual monorepo checkout, which structurally
rules out the stale-repo failure described below. The leftover
`apps/api/buildspec.yml` is dead (it was the old CodeBuild build spec).

Manual deploy still works from a machine that has `samconfig.toml`:
`cd apps/api && sam build && sam deploy`. On a brand-new machine the first
manual deploy needs `--parameter-overrides` for the NoEcho params; the stack
remembers them after that.

**History — why not CodePipeline:** the `CreditCardOddsAPI` CodePipeline +
`CreditCardOddsAPI-Builder` CodeBuild project were **deleted on 2026-05-08**.
They had been pointing at the obsolete pre-monorepo
`CreditCardOdds/creditcardodds-api` repo (different GitHub org from this
monorepo). Triggering the pipeline pulled that stale template — missing 20+
Lambdas added since the migration — and CloudFormation deleted those
functions from production. Recovery required a manual
`aws cloudformation deploy` with full param overrides + a freshly generated
`IpHashPepper` (the previous value lived only on the deployer's machine and
was wiped from the stack when the broken template was applied).

### Data-pipeline workflows: the us-east-1 / us-east-2 region split

The `build-*.yml` data workflows straddle two regions, and this is
**deliberate, not a bug**:

- **S3 stays in us-east-2.** The data bucket `creditodds-cards-data`
  (holds `cards.json`, `articles.json`, `news.json`, and `best.json`)
  never migrated. So `aws s3 cp` steps — and the job-level
  `aws-region: us-east-2` default in `build-articles.yml`,
  `build-news.yml`, and `build-best.yml` — are correct.
- **Lambdas moved to us-east-1** with the rest of the stack (see us-east-1
  migration below). Any `aws lambda invoke` must pass `--region us-east-1`
  explicitly. `build-cards.yml` does both: job default `us-east-2` for the
  S3 upload, `--region us-east-1` on the `creditodds-sync-cards` invoke.
  `check-referrals.yml` is all us-east-1 (it only invokes Lambdas).

**Gotcha — IAM policy region ARNs (fixed 2026-07-11):** the `Build and Deploy
Cards` job started failing at the "Sync cards to database" step with
`AccessDeniedException ... not authorized to perform lambda:InvokeFunction on
arn:aws:lambda:us-east-1:...:creditodds-sync-cards`. The workflow region was
right, but the `InvokeSyncCards` inline policy on the **`GitHubActions-CreditOdds`**
role still pinned its `Resource` to the old `us-east-2` ARN (PR #1617 fixed the
workflow region refs but missed this policy). Fix was to repoint the ARN:

```
aws iam put-role-policy --role-name GitHubActions-CreditOdds \
  --policy-name InvokeSyncCards --policy-document '{"Version":"2012-10-17",
  "Statement":[{"Sid":"InvokeSyncCards","Effect":"Allow","Action":"lambda:InvokeFunction",
  "Resource":"arn:aws:lambda:us-east-1:953352003729:function:creditodds-sync-cards"}]}'
```

While it was broken, `cards.json` still synced to S3/CDN (live site stayed
current) but the **DB layer** (numeric `card_id`, `card_stats`, and CardWire
`wire_changes` → social posts) silently stalled. When touching post-migration
infra, check IAM policy Resource ARNs for stale `us-east-2` regions, not just
workflow YAML.

## Newsletter (Brevo)

- Weekly newsletters are sent from **Brevo** (free tier: unlimited contacts,
  300 emails/day). Campaigns are composed and sent in the Brevo UI; this repo
  only manages the audience and subscription state.
- **Audience sync**: `NewsletterSyncFunction` (daily, 06:15 UTC) mirrors
  Firebase Auth users into the Brevo newsletter list — upserts everyone with
  an email, prunes list members whose account no longer exists. Idempotent;
  invoke it manually for a backfill. It never touches `emailBlacklisted`, so
  unsubscribes always stick.
- **Subscription state lives in Brevo only** (no DB column): the profile-page
  toggle goes through `GET/PUT /newsletter-settings`, which reads/writes the
  contact's `emailBlacklisted` flag — the same suppression the email
  unsubscribe link uses.
- **Stack params** (all `Default: ""`, integration no-ops until set):
  `BrevoApiKey`, `BrevoNewsletterListId` (numeric list id), and
  `FirebaseServiceAccountB64` (base64 service-account JSON — required for
  `listUsers`/`deleteUser`; plain token verification never needed it).

## Odds-check follow-up email

- `OddsCheckFollowupFunction` (daily, 16:30 UTC) sends a **one-time** email
  asking people who checked their odds 21 to 180 days ago, and have not
  submitted a data point since, to share an application result. It names the
  cards they clicked Apply on while signed in, when there are any.
- **Off by default.** The schedule no-ops unless the stack param
  `OddsCheckFollowupEnabled` is `"true"`. Manual invoke payloads work either
  way: `{"dryRun":true}` lists who would be emailed (masked, no sends, no
  writes); `{"testTo":"address"}` sends one sample to that address.
  `OddsCheckFollowupNotBefore` (YYYY-MM-DD, optional) ignores odds checks made
  before that date.
- This is the only email that asks for something, so it is treated as a
  solicitation, not a service notice: one email per user ever
  (`followup_emails` table, migration 061, row claimed before the send),
  newsletter-unsubscribed users are skipped, and each email carries a stop
  link (`/email-preferences?t=<token>` -> `POST /followup-optout`). Keep
  those guarantees if you add another follow-up kind.

## Database

- MySQL database hosted on AWS (RDS), inside a **private VPC** — not reachable
  from a local machine.
- Migrations in `apps/api/migrations/`, numbered sequentially and
  **single-statement only** (split multi-step changes into `NNNa_*`, `NNNb_*`).
- To run a migration: wire `RunMigrationHandler` into `template.yml`, deploy,
  invoke it, then unwire it. The `apps/api/scripts/run-migration.js` helper only
  works from inside the VPC.
