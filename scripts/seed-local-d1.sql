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

-- Deactivate any legacy DEMO pricing versions while preserving historical quotes.
UPDATE pricing_versions
SET is_active = 0
WHERE id IN ('prc_demo_v1', 'prc_campus01_v1');

-- Official A4 Rate Card v2 (integer paise per printed page-side; A3 intentionally unconfigured).
-- Zero service fee, zero minimum order charge, zero duplicate duplex discount.
INSERT OR IGNORE INTO pricing_versions (
    id, shop_id, version_number, label, currency,
    a4_bw_per_page_paise, a4_color_per_page_paise,
    a3_bw_per_page_paise, a3_color_per_page_paise,
    duplex_policy, duplex_discount_per_sheet_paise,
    service_fee_paise, min_order_paise, is_active, is_demo, created_at
) VALUES (
    'prc_demo_v2_official_a4',
    'shop_demo_local',
    2,
    'Official A4 Rate Card v2',
    'INR',
    200, 1000, 0, 0,
    'PER_IMPRESSION', 0,
    0, 0, 1, 0,
    '2026-12-25T01:25:00.000Z'
);

INSERT OR IGNORE INTO pricing_versions (
    id, shop_id, version_number, label, currency,
    a4_bw_per_page_paise, a4_color_per_page_paise,
    a3_bw_per_page_paise, a3_color_per_page_paise,
    duplex_policy, duplex_discount_per_sheet_paise,
    service_fee_paise, min_order_paise, is_active, is_demo, created_at
) VALUES (
    'prc_campus01_v2_official_a4',
    'shop_campus_01',
    2,
    'Official A4 Rate Card v2',
    'INR',
    200, 1000, 0, 0,
    'PER_IMPRESSION', 0,
    0, 0, 1, 0,
    '2026-12-25T01:25:00.000Z'
);

-- All 12 Official A4 Tiers for shop_demo_local (prc_demo_v2_official_a4)
INSERT OR IGNORE INTO pricing_tiers (id, pricing_version_id, paper_size, color_mode, duplex, min_pages, max_pages, rate_per_page_side_paise, created_at) VALUES
('pt_demo_cs_1',  'prc_demo_v2_official_a4', 'A4', 'color', 0,   1,  10, 1000, '2026-12-25T01:25:00.000Z'),
('pt_demo_cs_2',  'prc_demo_v2_official_a4', 'A4', 'color', 0,  11, 100,  900, '2026-12-25T01:25:00.000Z'),
('pt_demo_cs_3',  'prc_demo_v2_official_a4', 'A4', 'color', 0, 101, NULL, 700, '2026-12-25T01:25:00.000Z'),
('pt_demo_bws_1', 'prc_demo_v2_official_a4', 'A4', 'bw',    0,   1,  10,  200, '2026-12-25T01:25:00.000Z'),
('pt_demo_bws_2', 'prc_demo_v2_official_a4', 'A4', 'bw',    0,  11, 100,  150, '2026-12-25T01:25:00.000Z'),
('pt_demo_bws_3', 'prc_demo_v2_official_a4', 'A4', 'bw',    0, 101, NULL, 100, '2026-12-25T01:25:00.000Z'),
('pt_demo_cd_1',  'prc_demo_v2_official_a4', 'A4', 'color', 1,   1,  10,  700, '2026-12-25T01:25:00.000Z'),
('pt_demo_cd_2',  'prc_demo_v2_official_a4', 'A4', 'color', 1,  11, 100,  600, '2026-12-25T01:25:00.000Z'),
('pt_demo_cd_3',  'prc_demo_v2_official_a4', 'A4', 'color', 1, 101, NULL, 350, '2026-12-25T01:25:00.000Z'),
('pt_demo_bwd_1', 'prc_demo_v2_official_a4', 'A4', 'bw',    1,   1,  10,  200, '2026-12-25T01:25:00.000Z'),
('pt_demo_bwd_2', 'prc_demo_v2_official_a4', 'A4', 'bw',    1,  11, 100,  100, '2026-12-25T01:25:00.000Z'),
('pt_demo_bwd_3', 'prc_demo_v2_official_a4', 'A4', 'bw',    1, 101, NULL,  80, '2026-12-25T01:25:00.000Z');

-- All 12 Official A4 Tiers for shop_campus_01 (prc_campus01_v2_official_a4)
INSERT OR IGNORE INTO pricing_tiers (id, pricing_version_id, paper_size, color_mode, duplex, min_pages, max_pages, rate_per_page_side_paise, created_at) VALUES
('pt_c01_cs_1',  'prc_campus01_v2_official_a4', 'A4', 'color', 0,   1,  10, 1000, '2026-12-25T01:25:00.000Z'),
('pt_c01_cs_2',  'prc_campus01_v2_official_a4', 'A4', 'color', 0,  11, 100,  900, '2026-12-25T01:25:00.000Z'),
('pt_c01_cs_3',  'prc_campus01_v2_official_a4', 'A4', 'color', 0, 101, NULL, 700, '2026-12-25T01:25:00.000Z'),
('pt_c01_bws_1', 'prc_campus01_v2_official_a4', 'A4', 'bw',    0,   1,  10,  200, '2026-12-25T01:25:00.000Z'),
('pt_c01_bws_2', 'prc_campus01_v2_official_a4', 'A4', 'bw',    0,  11, 100,  150, '2026-12-25T01:25:00.000Z'),
('pt_c01_bws_3', 'prc_campus01_v2_official_a4', 'A4', 'bw',    0, 101, NULL, 100, '2026-12-25T01:25:00.000Z'),
('pt_c01_cd_1',  'prc_campus01_v2_official_a4', 'A4', 'color', 1,   1,  10,  700, '2026-12-25T01:25:00.000Z'),
('pt_c01_cd_2',  'prc_campus01_v2_official_a4', 'A4', 'color', 1,  11, 100,  600, '2026-12-25T01:25:00.000Z'),
('pt_c01_cd_3',  'prc_campus01_v2_official_a4', 'A4', 'color', 1, 101, NULL, 350, '2026-12-25T01:25:00.000Z'),
('pt_c01_bwd_1', 'prc_campus01_v2_official_a4', 'A4', 'bw',    1,   1,  10,  200, '2026-12-25T01:25:00.000Z'),
('pt_c01_bwd_2', 'prc_campus01_v2_official_a4', 'A4', 'bw',    1,  11, 100,  100, '2026-12-25T01:25:00.000Z'),
('pt_c01_bwd_3', 'prc_campus01_v2_official_a4', 'A4', 'bw',    1, 101, NULL,  80, '2026-12-25T01:25:00.000Z');
