import { toPlainText, toSlack, toTeams } from '../../src/core/format';
import { planTypeForService } from '../../src/core/service-map';
import { upfrontAmount } from '../../src/clients/savingsplans';

const m = { event: 'INTENT_QUEUED' as const, title: 'T', lines: ['a'], facts: [['k', 'v']] as Array<[string, string]> };

describe('formatters', () => {
  it('render all channels', () => {
    expect(toPlainText(m)).toContain('- k: v');
    expect(JSON.stringify(toSlack(m))).toContain('*k*\\nv');
    expect(JSON.stringify(toTeams(m))).toContain('AdaptiveCard');
  });
});

describe('planTypeForService', () => {
  it.each([
    ['Amazon Elastic Compute Cloud - Compute', 'Compute'],
    ['AWS Lambda', 'Compute'],
    ['Amazon Elastic Container Service', 'Compute'],
    ['Amazon Relational Database Service', 'Database'],
    ['Amazon DynamoDB', 'Database'],
    ['Amazon SageMaker', 'SageMaker'],
    ['Amazon Simple Storage Service', undefined],
  ])('%s -> %s', (svc, type) => expect(planTypeForService(svc)).toBe(type));
});

describe('upfrontAmount', () => {
  it('is 50% of total value for Partial Upfront only', () => {
    expect(upfrontAmount(1, 1, 'Partial Upfront')).toBe('4380.00');
    expect(upfrontAmount(1, 1, 'All Upfront')).toBeUndefined();
    expect(upfrontAmount(1, 3, 'No Upfront')).toBeUndefined();
  });
});
