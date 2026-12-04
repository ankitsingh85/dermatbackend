import mongoose from "mongoose";
import ProductModel from "../models/Products";
import B2BProductModel from "../models/B2BProduct";
import TreatmentPlan from "../models/treatmentplans";

/** GST % used when an item has no rate of its own: consultations, courses,
 * workshops, clinic plans, hiring fees, and treatments whose plan has no
 * GST % saved (same fallback as treatment commissions). */
export const DEFAULT_SERVICE_GST_PERCENT = 18;

const round2 = (n: number) => Math.round(n * 100) / 100;

const isObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id);

type Line = {
  id?: any;
  price?: number;
  quantity?: number;
  itemType?: string;
  clinicId?: any;
  gstPercent?: number;
  hsnCode?: string;
};

export type LineGst = { rate: number; hsnCode?: string };

/** Looks up each line's GST % (and HSN code) from the item it was bought
 * from: Product.taxPercent, B2BProduct.gst, or the treatment plan's GST %
 * for the chosen clinic. Lines in `groups` that already carry a saved
 * gstPercent (snapshotted at purchase) keep it. */
export const lookupLineGst = async (groups: { lines: Line[]; serviceOnly?: boolean }[]) => {
  const productIds = new Set<string>();
  const treatmentIds = new Set<string>();
  for (const g of groups) {
    if (g.serviceOnly) continue;
    for (const line of g.lines) {
      if (typeof line.gstPercent === "number") continue;
      const id = String(line.id || "");
      if (!isObjectId(id)) continue;
      if (line.itemType === "treatment") treatmentIds.add(id);
      else if (line.itemType !== "consultation") productIds.add(id);
    }
  }

  const ids = Array.from(productIds);
  const [products, b2bProducts, plans] = await Promise.all([
    ids.length ? ProductModel.find({ _id: { $in: ids } }).select("taxPercent hsnCode").lean() : [],
    ids.length
      ? B2BProductModel.find({ _id: { $in: ids } }).select("gst taxIncluded hsnCode").lean()
      : [],
    treatmentIds.size
      ? (TreatmentPlan as any).find({ _id: { $in: Array.from(treatmentIds) } }).select("clinicPricing").lean()
      : [],
  ]);

  const productInfo = new Map<string, LineGst>();
  for (const p of products as any[]) {
    productInfo.set(String(p._id), { rate: Number(p.taxPercent) || 0, hsnCode: p.hsnCode || undefined });
  }
  for (const p of b2bProducts as any[]) {
    // A price marked "tax not included" was charged as-is, with no GST on top.
    productInfo.set(String(p._id), {
      rate: p.taxIncluded === false ? 0 : Number(p.gst) || 0,
      hsnCode: p.hsnCode || undefined,
    });
  }
  const planMap = new Map<string, any>((plans as any[]).map((p) => [String(p._id), p]));

  const resolve = (line: Line, serviceOnly?: boolean): LineGst => {
    if (typeof line.gstPercent === "number") return { rate: line.gstPercent, hsnCode: line.hsnCode };
    if (serviceOnly) return { rate: DEFAULT_SERVICE_GST_PERCENT };
    const id = String(line.id || "");
    if (line.itemType === "treatment") {
      const pricing: any[] = planMap.get(id)?.clinicPricing || [];
      const forClinic = pricing.find((cp) => line.clinicId && String(cp.clinic) === String(line.clinicId));
      const rate = forClinic?.gstPercent ?? pricing.find((cp) => cp.gstPercent != null)?.gstPercent;
      return { rate: rate != null ? Number(rate) : DEFAULT_SERVICE_GST_PERCENT };
    }
    if (line.itemType === "consultation") return { rate: DEFAULT_SERVICE_GST_PERCENT };
    // course:/workshop: lines, and products deleted since, fall back.
    return productInfo.get(id) || { rate: DEFAULT_SERVICE_GST_PERCENT };
  };

  return groups.map((g) => g.lines.map((line) => resolve(line, g.serviceOnly)));
};

/** Splits a GST-inclusive amount paid into taxable value + GST. Prices on
 * the site already include GST, so each line is backed out with its own
 * rate: price ÷ (1 + rate/100). A coupon discount is spread over the lines
 * in proportion to their value first, so taxable + GST = amount paid. */
export const splitGst = (lines: Line[], rates: number[], totalAmount: number) => {
  const total = Number(totalAmount) || 0;
  const gross = lines.map((l) => (Number(l.price) || 0) * (Number(l.quantity) || 1));
  const subtotal = gross.reduce((a, b) => a + b, 0);
  const factor = subtotal > 0 ? total / subtotal : 0;

  const byRate = new Map<number, { taxable: number; gst: number }>();
  let taxable = 0;
  if (subtotal > 0) {
    gross.forEach((g, i) => {
      const paid = g * factor;
      const lineTaxable = paid / (1 + rates[i] / 100);
      taxable += lineTaxable;
      const slot = byRate.get(rates[i]) || { taxable: 0, gst: 0 };
      slot.taxable += lineTaxable;
      slot.gst += paid - lineTaxable;
      byRate.set(rates[i], slot);
    });
  } else {
    taxable = total / (1 + DEFAULT_SERVICE_GST_PERCENT / 100);
    byRate.set(DEFAULT_SERVICE_GST_PERCENT, { taxable, gst: total - taxable });
  }
  taxable = round2(taxable);

  return {
    taxableAmount: taxable,
    gstAmount: round2(total - taxable),
    gstRates: Array.from(byRate.keys()).sort((a, b) => a - b),
    gstBreakdown: Array.from(byRate.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rate, v]) => ({ rate, taxable: round2(v.taxable), gst: round2(v.gst) })),
  };
};

type GstRow = { products?: Line[]; totalAmount?: number; category?: string; [key: string]: any };

/** Adds taxableAmount, gstAmount, gstRates and gstBreakdown to each
 * transaction row. Uses the GST % saved on the order line at purchase when
 * present, otherwise looks it up from the item. */
export const attachGstBreakdown = async <T extends GstRow>(rows: T[]) => {
  const rates = await lookupLineGst(
    rows.map((row) => ({
      lines: row.products || [],
      serviceOnly: row.category === "clinicSubscription" || row.category === "hiringFee",
    }))
  );
  return rows.map((row, i) =>
    row.category === "onlinetest"
      ? {
          ...row,
          taxableAmount: 0,
          gstAmount: 0,
          gstRates: [],
          gstBreakdown: [],
          lineGstRates: (row.products || []).map(() => null),
          lineHsnCodes: (row.products || []).map(() => null),
        }
      : {
    ...row,
    ...splitGst(row.products || [], rates[i].map((r) => r.rate), Number(row.totalAmount) || 0),
    lineGstRates: rates[i].map((r) => r.rate),
    lineHsnCodes: rates[i].map((r) => r.hsnCode || null),
  });
};
