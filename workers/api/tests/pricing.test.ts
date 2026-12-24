import { describe, expect, it } from 'vitest';
import { calculatePrintPrice, type PricingRuleInput } from '../src/pricing/calculator';

const DEMO_RULE: PricingRuleInput = {
  id: 'prc_demo_v1',
  versionNumber: 1,
  currency: 'INR',
  a4BwPerPagePaise: 200,
  a4ColorPerPagePaise: 1000,
  a3BwPerPagePaise: 500,
  a3ColorPerPagePaise: 2000,
  duplexPolicy: 'PER_IMPRESSION_DISCOUNT',
  duplexDiscountPerSheetPaise: 50,
  serviceFeePaise: 0,
  minOrderPaise: 500,
};

describe('M3 integer-paise pricing engine', () => {
  it('single-page simplex applies minimum order adjustment', () => {
    const res = calculatePrintPrice(DEMO_RULE, {
      verifiedPageCount: 1,
      copies: 1,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: false,
    });
    expect(res.printedPageSides).toBe(1);
    expect(res.physicalSheets).toBe(1);
    expect(res.baseAmountPaise).toBe(200);
    expect(res.minOrderAdjustmentPaise).toBe(300);
    expect(res.totalAmountPaise).toBe(500);
  });

  it('10-page document, 2 copies, simplex vs duplex', () => {
    const simplex = calculatePrintPrice(DEMO_RULE, {
      verifiedPageCount: 10,
      copies: 2,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: false,
    });
    expect(simplex.printedPageSides).toBe(20);
    expect(simplex.physicalSheets).toBe(20);
    expect(simplex.duplexDiscountPaise).toBe(0);
    expect(simplex.totalAmountPaise).toBe(4000);

    const duplex = calculatePrintPrice(DEMO_RULE, {
      verifiedPageCount: 10,
      copies: 2,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: true,
    });
    expect(duplex.printedPageSides).toBe(20);
    expect(duplex.physicalSheets).toBe(10);
    expect(duplex.doubleSidedSheets).toBe(10);
    expect(duplex.duplexDiscountPaise).toBe(500);
    expect(duplex.totalAmountPaise).toBe(3500);
  });

  it('odd page count duplex uses per-copy ceiling division (never merges copies)', () => {
    // 5 pages * 3 copies duplex:
    //   Per copy: ceil(5/2) = 3 sheets, 2 double-sided sheets
    //   Total: 9 physical sheets (NOT ceil(15/2)=8!), 6 double-sided sheets
    const res = calculatePrintPrice(DEMO_RULE, {
      verifiedPageCount: 5,
      copies: 3,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'landscape',
      duplex: true,
    });
    expect(res.printedPageSides).toBe(15);
    expect(res.sheetsPerCopy).toBe(3);
    expect(res.physicalSheets).toBe(9);
    expect(res.doubleSidedSheets).toBe(6);
    expect(res.baseAmountPaise).toBe(3000);
    expect(res.duplexDiscountPaise).toBe(300);
    expect(res.totalAmountPaise).toBe(2700);
  });

  it('handles A3 color with service fee and PER_SHEET policy', () => {
    const sheetRule: PricingRuleInput = {
      ...DEMO_RULE,
      id: 'prc_v2',
      versionNumber: 2,
      duplexPolicy: 'PER_SHEET',
      serviceFeePaise: 150,
      minOrderPaise: 0,
    };
    const res = calculatePrintPrice(sheetRule, {
      verifiedPageCount: 3,
      copies: 2,
      colorMode: 'color',
      paperSize: 'A3',
      orientation: 'portrait',
      duplex: true,
    });
    // 3 pages duplex = 2 sheets/copy * 2 copies = 4 sheets
    expect(res.physicalSheets).toBe(4);
    expect(res.billableImpressions).toBe(4);
    expect(res.baseAmountPaise).toBe(8000);
    expect(res.serviceFeePaise).toBe(150);
    expect(res.totalAmountPaise).toBe(8150);
    expect(Number.isInteger(res.totalAmountPaise)).toBe(true);
  });
});
