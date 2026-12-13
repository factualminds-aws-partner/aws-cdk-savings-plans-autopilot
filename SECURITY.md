# Security policy

This project can buy AWS Savings Plans, which are financial commitments of one or three years. Treat any bug that could cause an unintended purchase as a security issue.

## Reporting a vulnerability

Do not open a public issue. Use GitHub's **Report a vulnerability** button on the repository's Security tab (private vulnerability reporting). We aim to reply within five working days.

## Hardening built in

- Purchasing is off by default (`purchaseEnabled: false`).
- Only the function that buys gets `savingsplans:CreateSavingsPlan`, and only with the managed tag on the request.
- `DeleteQueuedSavingsPlan` and `TagResource` are limited to plans carrying the managed tag.
- Webhook URLs stay in Secrets Manager; functions receive only the secret ARN.
- State, reports, logs, Lambda environment and the SNS topic are encrypted with a customer managed KMS key.
