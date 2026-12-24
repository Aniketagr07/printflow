import { describe, expect, it } from 'vitest';
import {
  calculatePrintPrice,
  UnsupportedPricingError,
  type PricingRuleInput,
} from '../src/pricing/calculator';

const OFFICIAL_A4_RULE: PricingRuleInput = {
  id: 'prc_demo_v2_official_a4',
  versionNumber: 2,
  currency: 'INR',
  serviceFeePaise: 0,
  minOrderPaise: 0,
  tiers: [
    // Colour simplex
    { paperSize: 'A4', colorMode: 'color', duplex: false, minPages: 1, maxPages: 10, ratePerPageSidePaise: 1000 },
    { paperSize: 'A4', colorMode: 'color', duplex: false, minPages: 11, maxPages: 100, ratePerPageSidePaise: 900 },
    { paperSize: 'A4', colorMode: 'color', duplex: false, minPages: 101, maxPages: null, ratePerPageSidePaise: 700 },
    // B&W simplex
    { paperSize: 'A4', colorMode: 'bw', duplex: false, minPages: 1, maxPages: 10, ratePerPageSidePaise: 200 },
    { paperSize: 'A4', colorMode: 'bw', duplex: false, minPages: 11, maxPages: 100, ratePerPageSidePaise: 150 },
    { paperSize: 'A4', colorMode: 'bw', duplex: false, minPages: 101, maxPages: null, ratePerPageSidePaise: 100 },
    // Colour duplex
    { paperSize: 'A4', colorMode: 'color', duplex: true, minPages: 1, maxPages: 10, ratePerPageSidePaise: 700 },
    { paperSize: 'A4', colorMode: 'color', duplex: true, minPages: 11, maxPages: 100, ratePerPageSidePaise: 600 },
    { paperSize: 'A4', colorMode: 'color', duplex: true, minPages: 101, maxPages: null, ratePerPageSidePaise: 350 },
    // B&W duplex
    { paperSize: 'A4', colorMode: 'bw', duplex: true, minPages: 1, maxPages: 10, ratePerPageSidePaise: 200 },
    { paperSize: 'A4', colorMode: 'bw', duplex: true, minPages: 11, maxPages: 100, ratePerPageSidePaise: 100 },
    { paperSize: 'A4', colorMode: 'bw', duplex: true, minPages: 101, maxPages: null, ratePerPageSidePaise: 80 },
  ],
};

describe('Official A4 Tiered Rate Card (integer paise)', () => {
  it.each([
    // Colour simplex
    ['color', false, 1, 1000],
    ['color', false, 10, 1000],
    ['color', false, 11, 900],
    ['color', false, 100, 900],
    ['color', false, 101, 700],
    // B&W simplex
    ['bw', false, 1, 200],
    ['bw', false, 10, 200],
    ['bw', false, 11, 150],
    ['bw', false, 100, 150],
    ['bw', false, 101, 100],
    // Colour duplex
    ['color', true, 1, 700],
    ['color', true, 10, 700],
    ['color', true, 11, 600],
    ['color', true, 100, 600],
    ['color', true, 101, 350],
    // B&W duplex
    ['bw', true, 1, 200],
    ['bw', true, 10, 200],
    ['bw', true, 11, 100],
    ['bw', true, 100, 100],
    ['bw', true, 101, 80],
  ] as const)(
    'selects exact tier rate for %s duplex=%s pages=%i -> %i paise',
    (colorMode, duplex, pages, expectedRate) => {
      const res = calculatePrintPrice(OFFICIAL_A4_RULE, {
        verifiedPageCount: pages,
        copies: 1,
        colorMode,
        paperSize: 'A4',
        orientation: 'portrait',
        duplex,
      });
      expect(res.unitRatePaise).toBe(expectedRate);
      expect(res.totalAmountPaise).toBe(pages * expectedRate);
      expect(res.duplexDiscountPaise).toBe(0);
      expect(res.serviceFeePaise).toBe(0);
      expect(res.minOrderAdjustmentPaise).toBe(0);
      expect(Number.isInteger(res.totalAmountPaise)).toBe(true);
    },
  );

  it('matches all three prompt examples exactly', () => {
    // 10-page colour simplex, 2 copies -> 10 * ₹10 * 2 = ₹200 (20000 paise)
    const ex1 = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 10,
      copies: 2,
      colorMode: 'color',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: false,
    });
    expect(ex1.unitRatePaise).toBe(1000); // tier chosen from 10 pages, NOT 20!
    expect(ex1.printedPageSides).toBe(20);
    expect(ex1.totalAmountPaise).toBe(20000);

    // 10-page colour duplex, 2 copies -> 10 * ₹7 * 2 = ₹140 (14000 paise)
    const ex2 = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 10,
      copies: 2,
      colorMode: 'color',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: true,
    });
    expect(ex2.unitRatePaise).toBe(700);
    expect(ex2.printedPageSides).toBe(20);
    expect(ex2.physicalSheets).toBe(10);
    expect(ex2.totalAmountPaise).toBe(14000);

    // 101-page B&W duplex, 1 copy -> 101 * ₹0.80 = ₹80.80 (8080 paise)
    const ex3 = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 101,
      copies: 1,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: true,
    });
    expect(ex3.unitRatePaise).toBe(80);
    expect(ex3.printedPageSides).toBe(101);
    expect(ex3.physicalSheets).toBe(51); // odd-page ceiling; blank reverse NOT charged
    expect(ex3.totalAmountPaise).toBe(8080);
  });

  it('integer paise precision for ₹1.50, ₹0.80, and ₹3.50 across multiple copies', () => {
    // 11-page B&W simplex * 3 copies = 33 * 150 = 4950 paise (₹49.50)
    const bwSimplex = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 11,
      copies: 3,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: false,
    });
    expect(bwSimplex.totalAmountPaise).toBe(4950);

    // 101-page colour duplex * 3 copies = 303 * 350 = 106050 paise (₹1060.50)
    const colDuplex = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 101,
      copies: 3,
      colorMode: 'color',
      paperSize: 'A4',
      orientation: 'landscape',
      duplex: true,
    });
    expect(colDuplex.sheetsPerCopy).toBe(51);
    expect(colDuplex.physicalSheets).toBe(153);
    expect(colDuplex.totalAmountPaise).toBe(106050);

    // 101-page B&W duplex * 3 copies = 303 * 80 = 24240 paise (₹242.40)
    const bwDuplex = calculatePrintPrice(OFFICIAL_A4_RULE, {
      verifiedPageCount: 101,
      copies: 3,
      colorMode: 'bw',
      paperSize: 'A4',
      orientation: 'portrait',
      duplex: true,
    });
    expect(bwDuplex.physicalSheets).toBe(153);
    expect(bwDuplex.totalAmountPaise).toBe(24240);
  });

  it('rejects unsupported A3 paper size clearly', () => {
    expect(() =>
      calculatePrintPrice(OFFICIAL_A4_RULE, {
        verifiedPageCount: 5,
        copies: 1,
        colorMode: 'bw',
        paperSize: 'A3',
        orientation: 'portrait',
        duplex: false,
      }),
    ).toThrow(UnsupportedPricingError);
  });
});
