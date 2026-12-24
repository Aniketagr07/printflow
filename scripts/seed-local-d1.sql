-- Local development seed data ONLY (do NOT run against production D1).
-- Usage:
--   cd workers/api
--   npx wrangler d1 execute printflow-local --local --file=../../scripts/seed-local-d1.sql

INSERT OR IGNORE INTO shops (id, code, name, status, currency, created_at, updated_at)
VALUES (
    'shop_demo_local',
    'DEMO-SHOP',
    'PrintFlow Demo Shop (Local)',
    'ACTIVE',
    'INR',
    '2026-12-25T00:00:00.000Z',
    '2026-12-25T00:00:00.000Z'
);

INSERT OR IGNORE INTO shops (id, code, name, status, currency, created_at, updated_at)
VALUES (
    'shop_campus_01',
    'CAMPUS-01',
    'Campus Photocopy Center 01 (Local)',
    'ACTIVE',
    'INR',
    '2026-12-25T00:00:00.000Z',
    '2026-12-25T00:00:00.000Z'
);
