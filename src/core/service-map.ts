import { PlanType } from './config';

/**
 * Maps a Cost Explorer SERVICE dimension value to the Savings Plans type that can cover it.
 * Lists from the Savings Plans user guide ("Savings Plans types"). EC2 Instance Savings Plans are out of scope.
 */
const PATTERNS: ReadonlyArray<[PlanType, RegExp]> = [
  ['SageMaker', /SageMaker/i],
  ['Compute', /Elastic Compute Cloud|AWS Lambda|Elastic Container Service|Fargate/i],
  [
    'Database',
    /Relational Database Service|Aurora|DynamoDB|ElastiCache|DocumentDB|Neptune|Keyspaces|Timestream|Database Migration Service|OpenSearch/i,
  ],
];

export function planTypeForService(service: string): PlanType | undefined {
  return PATTERNS.find(([, re]) => re.test(service))?.[0];
}
