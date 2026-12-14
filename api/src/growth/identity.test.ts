import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIdentityReport, type CandidateRecord, type CompanyRecord, type TidyrowFirmRecord } from './identity.js';

const HOLYROOD_CO = '70321a49-522a-4fad-a2fd-20eae8df139b';
const HOLYROOD_CAND = '45274d63-29b9-4168-9da1-c0f23af51711';
const GRETNA_CO = 'b5e3bc4d-5d7f-4c63-8a79-c63ac5734593';
const GRETNA_CAND = 'f6e7b357-7d9e-4ead-8430-5ca69df069a4';
const NORTH_ROAD_CAND = 'a275f82c-2649-4a4f-82e5-f1326d481d27';
const NN_CAND = '83a1a125-fb9c-40a8-a894-ef9701af816b';
const FUTURE_NORTH_ROAD_CO = '11111111-2222-4333-8444-555555555555';

const companies: CompanyRecord[] = [
  { id: HOLYROOD_CO, name: 'KELTAL LTD', company_number: 'SC900027', domain: 'keltal.fictional' },
  { id: GRETNA_CO, name: 'ZANTAL LIMITED', company_number: 'SC900028', domain: 'zantal.fictional' },
];
const candidates: CandidateRecord[] = [
  { id: HOLYROOD_CAND, name: 'KELTAL LTD', company_number: 'SC900027', promoted_company_id: HOLYROOD_CO, status: 'promoted' },
  { id: GRETNA_CAND, name: 'ZANTAL LIMITED', company_number: 'SC900028', promoted_company_id: GRETNA_CO, status: 'promoted' },
  { id: NORTH_ROAD_CAND, name: 'TALTAL DENTAL PRACTICE LIMITED', company_number: 'SC900029', promoted_company_id: null, status: 'unconfirmed_site' },
  { id: NN_CAND, name: 'CORMIR & CO LIMITED', company_number: 'SC900020', promoted_company_id: null, status: 'no_site' },
];
const firms: TidyrowFirmRecord[] = [
  { firm_id: HOLYROOD_CO, company_name: 'KELTAL LTD', website: 'https://keltal.fictional/', origin: 'local_verified' },
  { firm_id: GRETNA_CO, company_name: 'ZANTAL LIMITED', website: 'https://zantal.fictional/', origin: 'local_verified' },
  { firm_id: NORTH_ROAD_CAND, company_name: 'TALTAL DENTAL PRACTICE LIMITED', website: 'https://obertal.fictional/', origin: 'local_verified' },
  { firm_id: NN_CAND, company_name: 'CORMIR & CO LIMITED', website: 'https://cormir.fictional/', origin: 'local_verified' },
];

test('Holyrood i Gretna: firm_id = companies.id – przejęcie local_verified przez LINKARO bez duplikatu', () => {
  const report = buildIdentityReport({ companies, candidates, tidyrowFirms: firms });
  for (const id of [HOLYROOD_CO, GRETNA_CO]) {
    assert.deepEqual(report.tidyrow.find((r) => r.firmId === id), { firmId: id, kind: 'same_company_id', companyId: id });
    const identity = report.identities.find((i) => i.companyIds.includes(id))!;
    assert.equal(identity.companyIds.length, 1);
    assert.equal(identity.tidyrowFirmIds.length, 1);
  }
  assert.equal(report.duplicateRisks.length, 0);
  assert.equal(report.proposals.length, 0);
});

test('taltal: dziś firm_id = candidate_id (nie wypromowany); po promocji ta sama tożsamość wskazuje nowe companies.id i ryzyko duplikatu', () => {
  const before = buildIdentityReport({ companies, candidates, tidyrowFirms: firms });
  assert.deepEqual(before.tidyrow.find((r) => r.firmId === NORTH_ROAD_CAND), { firmId: NORTH_ROAD_CAND, kind: 'candidate_not_promoted', candidateId: NORTH_ROAD_CAND, companyId: null });

  const promoted = candidates.map((c) => (c.id === NORTH_ROAD_CAND ? { ...c, promoted_company_id: FUTURE_NORTH_ROAD_CO, status: 'promoted' } : c));
  const after = buildIdentityReport({
    companies: [...companies, { id: FUTURE_NORTH_ROAD_CO, name: 'TALTAL DENTAL PRACTICE LIMITED', company_number: 'SC900029', domain: 'obertal.fictional' }],
    candidates: promoted,
    tidyrowFirms: firms,
  });
  assert.deepEqual(after.tidyrow.find((r) => r.firmId === NORTH_ROAD_CAND), { firmId: NORTH_ROAD_CAND, kind: 'candidate_promoted', candidateId: NORTH_ROAD_CAND, companyId: FUTURE_NORTH_ROAD_CO });
  assert.deepEqual(after.duplicateRisks.map((r) => [r.firmId, r.companyId]), [[NORTH_ROAD_CAND, FUTURE_NORTH_ROAD_CO]]);
  const identity = after.identities.find((i) => i.companyIds.includes(FUTURE_NORTH_ROAD_CO))!;
  assert.ok(identity.tidyrowFirmIds.includes(NORTH_ROAD_CAND));
  assert.ok(identity.keys.some((k) => k.type === 'ch_number' && k.value === 'SC900029'));
});

test('ta sama vornvex jako nowy rekord companies (bez promocji kandydata) łączy się po numerze CH, nie po nazwie', () => {
  const report = buildIdentityReport({
    companies: [...companies, { id: FUTURE_NORTH_ROAD_CO, name: 'taltal Dental', company_number: 'sc 900029', domain: null }],
    candidates,
    tidyrowFirms: firms,
  });
  const resolution = report.tidyrow.find((r) => r.firmId === NORTH_ROAD_CAND)!;
  assert.equal(resolution.kind, 'candidate_matches_company', 'kandydat nie był promowany – inna etykieta niż promocja');
  assert.equal(resolution.companyId, FUTURE_NORTH_ROAD_CO);
});

test('dwa rekordy companies z tym samym numerem CH: propozycja scalenia, nie scalenie', () => {
  const report = buildIdentityReport({
    companies: [...companies, { id: '99999999-0000-4000-8000-000000000001', name: 'KELTAL', company_number: 'SC900027', domain: null }],
    candidates,
    tidyrowFirms: firms,
  });
  const proposal = report.proposals.find((p) => p.reason === 'multiple_companies')!;
  assert.equal(proposal.companyIds.length, 2);
  // Tidyrow nie jest automatycznie przypinany do żadnej z dwóch firm.
  assert.notEqual(report.tidyrow.find((r) => r.firmId === HOLYROOD_CO)?.kind, 'linked_by_ch_number');
});

test('sama wspólna domena nie łączy tożsamości – tylko propozycja; domeny publiczne są ignorowane', () => {
  const report = buildIdentityReport({
    companies: [
      { id: 'a0000000-0000-4000-8000-000000000001', name: 'A LTD', company_number: 'SC900030', domain: 'quiltal.fictional' },
      { id: 'a0000000-0000-4000-8000-000000000002', name: 'B LTD', company_number: 'SC900031', domain: 'quiltal.fictional' },
      { id: 'a0000000-0000-4000-8000-000000000003', name: 'C LTD', company_number: 'SC900032', domain: 'facebook.com' },
      { id: 'a0000000-0000-4000-8000-000000000004', name: 'D LTD', company_number: 'SC900033', domain: 'facebook.com' },
    ],
    candidates: [],
    tidyrowFirms: [],
  });
  assert.equal(report.identities.length, 4);
  assert.deepEqual(report.proposals.map((p) => p.reason), ['domain_only']);
});

test('domeny skrzynek prywatnych (outlook.com, gmail.com) i domeny wielu firm nie dają propozycji scalenia', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `b0000000-0000-4000-8000-00000000000${i}`, name: `F${i} LTD`, company_number: `SC00055${i}`, domain: 'spartal.fictional' }));
  const report = buildIdentityReport({
    companies: [
      ...many,
      { id: 'c0000000-0000-4000-8000-000000000001', name: 'X LTD', company_number: 'SC900034', domain: 'outlook.com' },
      { id: 'c0000000-0000-4000-8000-000000000002', name: 'Y LTD', company_number: 'SC900035', domain: 'outlook.com' },
      { id: 'c0000000-0000-4000-8000-000000000003', name: 'Z LTD', company_number: 'SC900036', domain: 'gmail.com' },
      { id: 'c0000000-0000-4000-8000-000000000004', name: 'W LTD', company_number: 'SC900037', domain: 'gmail.com' },
    ],
    candidates: [],
    tidyrowFirms: [],
  });
  assert.deepEqual(report.proposals, []);
  assert.deepEqual(report.ignoredSharedDomains, [{ domain: 'spartal.fictional', identities: 5 }]);
});
