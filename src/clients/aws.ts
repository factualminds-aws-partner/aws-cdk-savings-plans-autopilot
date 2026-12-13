import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { SavingsplansClient } from '@aws-sdk/client-savingsplans';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { S3Client } from '@aws-sdk/client-s3';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';

const retry = { maxAttempts: 5 };

/**
 * When the stack runs outside the management (payer) account, Cost Explorer and Savings Plans calls
 * go through a role there. The session policy narrows that shared role to this function's own actions.
 */
const billingCredentials = process.env.MANAGEMENT_ROLE_ARN
  ? fromTemporaryCredentials({
      params: {
        RoleArn: process.env.MANAGEMENT_ROLE_ARN,
        RoleSessionName: `sp-autopilot-${(process.env.AWS_LAMBDA_FUNCTION_NAME ?? 'cli').slice(-40)}`,
        Policy: process.env.MANAGEMENT_SESSION_POLICY,
        ExternalId: process.env.MANAGEMENT_EXTERNAL_ID,
      },
    })
  : undefined;

// Cost Explorer and Savings Plans are global APIs served from us-east-1.
export const ce = new CostExplorerClient({ region: 'us-east-1', credentials: billingCredentials, ...retry });
export const sp = new SavingsplansClient({ region: 'us-east-1', credentials: billingCredentials, ...retry });
export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient(retry), {
  marshallOptions: { removeUndefinedValues: true },
});
export const sns = new SNSClient(retry);
export const secrets = new SecretsManagerClient(retry);
export const s3 = new S3Client(retry);
