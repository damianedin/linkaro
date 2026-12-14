# LINKARO

LINKARO API and web application: company discovery, enrichment, outreach and growth pipeline.

## Setup
1. Copy `.env.example` to `.env` and fill in values.
2. Run PostgreSQL, apply `db/migrations/` in order, then `cd api && npm ci && npm test`.

## Not included in this repository
Production or customer data, database dumps, backups, logs, generated paperwork packages, n8n workflow exports, one-off production data scripts (`db/ops/`) and operational reports. Test fixtures use placeholder domains and addresses.
