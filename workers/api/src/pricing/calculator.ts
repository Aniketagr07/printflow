/**
 * PrintFlow M3 Server-Side Pricing Engine (Official A4 Tiered Rate Card).
 *
 * Money invariants:
 * - ALL monetary calculations use integer paise (INR minor units).
 * - ZERO floating-point arithmetic is used anywhere in pricing logic.
 * - Page tier selection uses the ORIGINAL document's verified PDF page count
 *   (NOT multiplied by copies).
 * - The same tier rate applies to every copy of the document.
 * - Blank reverse sides of odd-page duplex documents are NOT charged.
 * - Duplex uses its own rate table; NO separate duplex discount is applied.
 * - Paper sizes without configured tiers (e.g. A3) raise UNSUPPORTED_PAPER_SIZE.
 * - Service fees and minimum order charges default to 0 unless explicitly configured.
 */

export type DuplexPolicy = 'PER_IMPRESSION' | 'PER_IMPRESSION_DISCOUNT' | 'PER_SHEET';
export type ColorMode = 'bw' | 'color';
export type PaperSize = 'A4' | 'A3';
export type Orientation = 'portrait' | 'landscape';

export interface PricingTierInput {
  paperSize: PaperSize;
  colorMode: ColorMode;
  duplex: boolean;
  minPages: number;
  maxPages: number | null;
  ratePerPageSidePaise: number;
}

export interface PricingRuleInput {
  id: string;
  versionNumber: number;
  currency: string;
  tiers: PricingTierInput[];
  serviceFeePaise: number;
  minOrderPaise: number;
}

export interface PriceCalculationInput {
  verifiedPageCount: number;
  copies: number;
  colorMode: ColorMode;
  paperSize: PaperSize;
  orientation: Orientation;
  duplex: boolean;
}

export interface PriceCalculationResult {
  pricingVersionId: string;
  pricingVersionNumber: number;
  currency: string;
  pagesPerCopy: number;
  copies: number;
  colorMode: ColorMode;
  paperSize: PaperSize;
  orientation: Orientation;
  duplex: boolean;
  appliedTier: {
    minPages: number;
    maxPages: number | null;
    ratePerPageSidePaise: number;
  };
  printedPageSides: number;
  sheetsPerCopy: number;
  physicalSheets: number;
  billableImpressions: number;
  unitRatePaise: number;
  baseAmountPaise: number;
  duplexDiscountPaise: number;
  serviceFeePaise: number;
  subtotalPaise: number;
  minOrderAdjustmentPaise: number;
  totalAmountPaise: number;
}

export class UnsupportedPricingError extends Error {
  constructor(
    public readonly code: 'UNSUPPORTED_PAPER_SIZE' | 'PRICING_TIER_NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'UnsupportedPricingError';
  }
}

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer (got ${value}).`);
  }
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (got ${value}).`);
  }
}

/**
 * Pure deterministic integer-paise tiered price calculator.
 */
export function calculatePrintPrice(
  rule: PricingRuleInput,
  input: PriceCalculationInput,
): PriceCalculationResult {
  assertPositiveInt('verifiedPageCount', input.verifiedPageCount);
  assertPositiveInt('copies', input.copies);
  assertNonNegativeInt('serviceFeePaise', rule.serviceFeePaise);
  assertNonNegativeInt('minOrderPaise', rule.minOrderPaise);

  const paperTiers = rule.tiers.filter((t) => t.paperSize === input.paperSize);
  if (paperTiers.length === 0) {
    throw new UnsupportedPricingError(
      'UNSUPPORTED_PAPER_SIZE',
      `Pricing is not configured for paper size '${input.paperSize}'. Only configured sizes (currently A4) are supported.`,
    );
  }

  // Tier is selected strictly from the original document's verified page count.
  const matchedTier = paperTiers.find(
    (t) =>
      t.colorMode === input.colorMode &&
      t.duplex === input.duplex &&
      input.verifiedPageCount >= t.minPages &&
      (t.maxPages === null || input.verifiedPageCount <= t.maxPages),
  );

  if (!matchedTier) {
    throw new UnsupportedPricingError(
      'PRICING_TIER_NOT_FOUND',
      `No pricing tier configured for paperSize=${input.paperSize}, colorMode=${input.colorMode}, duplex=${input.duplex}, pageCount=${input.verifiedPageCount}.`,
    );
  }

  assertNonNegativeInt('ratePerPageSidePaise', matchedTier.ratePerPageSidePaise);

  const pagesPerCopy = input.verifiedPageCount;
  // Printed page-sides across all copies; blank reverse sides on odd duplex are NOT billed.
  const printedPageSides = pagesPerCopy * input.copies;
  // Physical sheets still use integer ceiling division PER COPY.
  const sheetsPerCopy = input.duplex ? Math.floor((pagesPerCopy + 1) / 2) : pagesPerCopy;
  const physicalSheets = sheetsPerCopy * input.copies;

  const billableImpressions = printedPageSides;
  const unitRatePaise = matchedTier.ratePerPageSidePaise;
  const baseAmountPaise = billableImpressions * unitRatePaise;

  // Duplex has its own discounted rate table; never subtract an extra duplex discount.
  const duplexDiscountPaise = 0;
  const subtotalPaise = baseAmountPaise + rule.serviceFeePaise;
  const minOrderAdjustmentPaise =
    subtotalPaise < rule.minOrderPaise ? rule.minOrderPaise - subtotalPaise : 0;
  const totalAmountPaise = subtotalPaise + minOrderAdjustmentPaise;

  return {
    pricingVersionId: rule.id,
    pricingVersionNumber: rule.versionNumber,
    currency: rule.currency,
    pagesPerCopy,
    copies: input.copies,
    colorMode: input.colorMode,
    paperSize: input.paperSize,
    orientation: input.orientation,
    duplex: input.duplex,
    appliedTier: {
      minPages: matchedTier.minPages,
      maxPages: matchedTier.maxPages,
      ratePerPageSidePaise: matchedTier.ratePerPageSidePaise,
    },
    printedPageSides,
    sheetsPerCopy,
    physicalSheets,
    billableImpressions,
    unitRatePaise,
    baseAmountPaise,
    duplexDiscountPaise,
    serviceFeePaise: rule.serviceFeePaise,
    subtotalPaise,
    minOrderAdjustmentPaise,
    totalAmountPaise,
  };
}
