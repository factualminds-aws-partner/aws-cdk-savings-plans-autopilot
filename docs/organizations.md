# AWS Organizations deployment

Savings Plans bought in the **management (payer) account** apply across the organization, subject to your billing preferences for discount sharing. Cost Explorer in the management account sees every member account. There are two ways to run the autopilot.

## Option A: run in the management account

The simplest setup. Deploy `bin/organizations.ts` without `-c autopilotAccount`:

```bash
npx cdk deploy -a 'npx ts-node --prefer-ts-exts bin/organizations.ts' SavingsPlansAutopilotOrg \
  -c managementAccount=111111111111 -c email=finops@example.com
```

Use `-c linkedAccountIds=222222222222,333333333333` to limit the analysis to some member accounts. This filters the Cost Explorer queries only; plans are still bought in the payer account.

## Option B: run in a delegated FinOps account

AWS recommends keeping workloads out of the management account. Cost Explorer and Savings Plans APIs, however, see the whole organization only from the payer. So the autopilot runs in a FinOps account and assumes one narrow role in the management account:

```bash
npx cdk deploy -a 'npx ts-node --prefer-ts-exts bin/organizations.ts' --all \
  -c managementAccount=111111111111 -c autopilotAccount=222222222222 \
  -c externalId="$(openssl rand -hex 16)" -c email=finops@example.com
```

This deploys two stacks:

| Stack | Account | Contents |
| --- | --- | --- |
| `SavingsPlansAutopilotManagementAccess` | management | IAM role `SavingsPlansAutopilotBillingAccess` |
| `SavingsPlansAutopilotOrg` | FinOps | the autopilot |

You need credentials for both accounts. Use a CDK profile per environment, or bootstrap the management account with `--trust 222222222222`.

How the access is limited:

- **Trust policy.** The role trusts only the FinOps account, only with the external ID, and only for principals whose ARN matches `arn:aws:iam::222222222222:role/SavingsPlansAutopilotOrg-*` (the autopilot's function roles).
- **Permissions.** The role holds the union of what the functions need: Cost Explorer reads, Savings Plans describe, create and delete queued, and tag. Create, delete and tag work only for plans with the managed tag.
- **Session policies.** Each function passes its own policy when it calls `AssumeRole`, so the reporter can never buy, even though the shared role could.

## SCP notes

Service control policies do not restrict the management account itself. They do apply to member accounts, so in Option B check any SCP on the FinOps account. It must allow:

- `sts:AssumeRole` on `arn:aws:iam::<management>:role/SavingsPlansAutopilotBillingAccess`
- the services the stack uses: `lambda`, `dynamodb`, `s3`, `sns`, `sqs`, `kms`, `logs`, `scheduler`, `events`, `secretsmanager`, `xray`, `cloudwatch`

If an SCP denies `savingsplans:*` or `ce:*` in member accounts, that is fine in Option B, because those calls run in the management account.

To stop anyone else buying Savings Plans, add an SCP on member accounts that denies `savingsplans:CreateSavingsPlan`. The autopilot is not affected, because it buys from the management account.

## Billing preferences

In the management account, **Billing preferences → Savings Plans and RI discount sharing** decides which accounts receive the discount. Keep sharing turned on for the accounts whose usage you analyze. Otherwise coverage will not improve where you expect it to.
