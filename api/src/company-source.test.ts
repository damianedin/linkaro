import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isFixtureSource, sourceClause } from './company-source.js';
import { evaluateContactability, type ContactFacts } from './outreach/contact-policy.js';

test('default "real" source excludes fixture rows and takes no parameter', () => {
  const clause = sourceClause('real', '$3');
  assert.equal(clause.sql, "source_code <> 'fixture'");
  assert.deepEqual(clause.params, []);
});

test('specific real sources filter by parameter, never by inline text', () => {
  for (const source of ['legacy_base', 'companies_house'] as const) {
    const clause = sourceClause(source, '$4');
    assert.equal(clause.sql, 'source_code = $4');
    assert.deepEqual(clause.params, [source]);
  }
});

test('fixture is returned only when requested explicitly', () => {
  const clause = sourceClause('fixture', '$1');
  assert.equal(clause.sql, 'source_code = $1');
  assert.deepEqual(clause.params, ['fixture']);
});

test('isFixtureSource identifies only the fixture code', () => {
  assert.equal(isFixtureSource('fixture'), true);
  assert.equal(isFixtureSource('companies_house'), false);
  assert.equal(isFixtureSource('legacy_base'), false);
  assert.equal(isFixtureSource(null), false);
  assert.equal(isFixtureSource(undefined), false);
});

test('fixture rows are blocked from contact regardless of status or verification', () => {
  const variants: ContactFacts[] = [
    { exists: true, sourceCode: 'fixture', status: 'approved', verificationStatus: 'verified', contactHold: false, suppressed: false, hasEmail: false, legalRulesApproved: true },
    { exists: true, sourceCode: 'fixture', status: 'pending', verificationStatus: null, contactHold: false, suppressed: false, hasEmail: false, legalRulesApproved: true },
    { exists: true, sourceCode: 'fixture', status: 'rejected', verificationStatus: 'verified', contactHold: false, suppressed: true, hasEmail: false, legalRulesApproved: true },
  ];
  for (const facts of variants) {
    assert.equal(evaluateContactability(facts), 'fixture_source');
  }
});
