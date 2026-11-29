import express, { Request, Response } from "express";
import mongoose from "mongoose";
import Order from "../models/order";
import TreatmentCommission from "../models/treatmentCommission";
import TreatmentPlan from "../models/treatmentplans";
import Clinic from "../models/clinic";

const router = express.Router();

// Fallback GST % when neither the saved row nor the treatment plan's
// per-clinic pricing has one.
const DEFAULT_GST_PERCENT = 18;

const round2 = (value: number) => Math.round((value || 0) * 100) / 100;

type PlanClinicPricing = { payableAmount?: number; gstPercent?: number };
// Key: `${treatmentPlanId}_${clinicId}`
type PlanPricingMap = Map<string, PlanClinicPricing>;

// Order line items store the treatment plan's _id as `id`. Pull the first
// ObjectId out of it in case a suffix was ever appended.
const extractPlanId = (itemId: unknown) => {
  const match = String(itemId ?? "").match(/[a-f0-9]{24}/i);
  return match ? match[0] : "";
};

/** Loads per-clinic pricing (payable amount + GST %) for the treatment
 * plans referenced by the given order line items. */
const loadPlanPricing = async (items: any[]): Promise<PlanPricingMap> => {
  const planIds = Array.from(
    new Set(items.map((item) => extractPlanId(item.id)).filter(Boolean))
  );
  const map: PlanPricingMap = new Map();
  if (!planIds.length) return map;

  const plans = await TreatmentPlan.find(
    { _id: { $in: planIds } },
    "clinicPricing"
  ).lean();

  for (const plan of plans as any[]) {
    for (const entry of plan.clinicPricing || []) {
      map.set(`${plan._id}_${entry.clinic}`, {
        payableAmount: entry.payableAmount,
        gstPercent: entry.gstPercent,
      });
    }
  }
  return map;
};

/** Loads clinic emails (keyed by clinic id) for the given order line items. */
const loadClinicEmails = async (items: any[]): Promise<Map<string, string>> => {
  const clinicIds = Array.from(
    new Set(
      items
        .map((item) => String(item.clinicId || ""))
        .filter((id) => mongoose.isValidObjectId(id))
    )
  );
  const map = new Map<string, string>();
  if (!clinicIds.length) return map;

  const clinics = await Clinic.find({ _id: { $in: clinicIds } }, "email").lean();
  for (const clinic of clinics as any[]) {
    if (clinic.email) map.set(String(clinic._id), String(clinic.email));
  }
  return map;
};

const getPlanPricing = (map: PlanPricingMap, item: any) =>
  map.get(`${extractPlanId(item.id)}_${item.clinicId}`);

type TreatmentCommissionRow = {
  key: string;
  orderId: string;
  itemId: string;
  bookingDate: Date;
  customerName: string;
  customerEmail?: string;
  treatmentPackage: string;
  clinicId: string;
  clinicName: string;
  clinicEmail: string;
  saleAmount: number;
  orderStatus: string;
  clinicPayableAmount: number;
  gstPercent: number;
  gstAmount: number;
  adjustmentAmount: number;
  netPayableAmount: number;
  settlementStatus: "Pending" | "Settled";
  settlementDate: Date | null;
  comments: string;
};

const buildRow = (
  order: any,
  item: any,
  record?: {
    clinicPayableAmount?: number;
    gstPercent?: number;
    adjustmentAmount?: number;
    settlementStatus?: "Pending" | "Settled";
    settlementDate?: Date | null;
    comments?: string;
  },
  planPricing?: PlanClinicPricing,
  clinicEmail?: string
): TreatmentCommissionRow => {
  const quantity = item.quantity || 1;
  // A value the admin saved on the row wins. Otherwise (no row yet, or the
  // old default of 0) fall back to the treatment plan's payable amount for
  // this clinic, multiplied by quantity like the sale amount.
  const clinicPayableAmount = round2(
    record?.clinicPayableAmount
      ? record.clinicPayableAmount
      : (planPricing?.payableAmount || 0) * quantity
  );
  const gstPercent =
    record?.gstPercent ?? planPricing?.gstPercent ?? DEFAULT_GST_PERCENT;
  const gstAmount = round2((clinicPayableAmount * gstPercent) / 100);
  const adjustmentAmount = round2(record?.adjustmentAmount || 0);
  const netPayableAmount = round2(clinicPayableAmount + gstAmount + adjustmentAmount);

  return {
    key: `${order._id}_${item.id}`,
    orderId: String(order._id),
    itemId: item.id,
    bookingDate: order.createdAt,
    customerName: order.userId?.name || "Guest",
    customerEmail: order.userId?.email,
    treatmentPackage: item.name,
    clinicId: item.clinicId || "",
    clinicName: item.clinicName || "Not specified",
    clinicEmail: clinicEmail || "",
    saleAmount: round2((item.price || 0) * (item.quantity || 1)),
    // Mirrors the clinic's own OTP-verified "start treatment" flow — once
    // that's done, it's a more accurate status than the generic
    // product-shipping values, same as the admin Transactions table.
    orderStatus:
      order.status === "Cancelled"
        ? "Cancelled"
        : order.treatmentStartedAt
        ? "Treatment Started"
        : order.status || "Pending",
    clinicPayableAmount,
    gstPercent,
    gstAmount,
    adjustmentAmount,
    netPayableAmount,
    settlementStatus: record?.settlementStatus || "Pending",
    settlementDate: record?.settlementDate || null,
    comments: record?.comments || "",
  };
};

/** ✅ ADMIN: Every treatment booking, one row per treatment line item per
 * clinic — so a treatment booked at 3 different clinics across different
 * orders shows up as 3 rows. */
router.get("/", async (_req: Request, res: Response) => {
  try {
    const orders = await Order.find({ "products.itemType": "treatment" })
      .populate("userId", "name email contactNo")
      .sort({ createdAt: -1 })
      .lean();

    const orderIds = orders.map((order: any) => order._id);
    const records = await TreatmentCommission.find({ orderId: { $in: orderIds } }).lean();
    const recordMap = new Map(records.map((r: any) => [`${r.orderId}_${r.itemId}`, r]));

    const itemsByOrder = (orders as any[]).map((order) => ({
      order,
      items: (order.products || []).filter(
        (item: any) => item.itemType === "treatment"
      ),
    }));
    const allItems = itemsByOrder.flatMap((o) => o.items);
    const [pricingMap, clinicEmails] = await Promise.all([
      loadPlanPricing(allItems),
      loadClinicEmails(allItems),
    ]);

    const rows: TreatmentCommissionRow[] = [];
    for (const { order, items } of itemsByOrder) {
      for (const item of items) {
        const record = recordMap.get(`${order._id}_${item.id}`);
        rows.push(
          buildRow(
            order,
            item,
            record,
            getPlanPricing(pricingMap, item),
            clinicEmails.get(String(item.clinicId))
          )
        );
      }
    }

    return res.json(rows);
  } catch (err: any) {
    console.error("❌ Error fetching treatment commissions:", err.message);
    return res.status(500).json({ message: "Failed to fetch treatment commissions" });
  }
});

/** ✅ CLINIC: Same rows as above, scoped to a single clinic — read-only view
 * of the settlement data admin has entered for that clinic's bookings. */
router.get("/clinic/:clinicId", async (req: Request, res: Response) => {
  try {
    const { clinicId } = req.params;
    if (!clinicId) {
      return res.status(400).json({ message: "Clinic id is required" });
    }

    const orders = await Order.find({
      "products.itemType": "treatment",
      "products.clinicId": clinicId,
    })
      .populate("userId", "name email contactNo")
      .sort({ createdAt: -1 })
      .lean();

    const orderIds = orders.map((order: any) => order._id);
    const records = await TreatmentCommission.find({
      orderId: { $in: orderIds },
      clinicId,
    }).lean();
    const recordMap = new Map(records.map((r: any) => [`${r.orderId}_${r.itemId}`, r]));

    const itemsByOrder = (orders as any[]).map((order) => ({
      order,
      items: (order.products || []).filter(
        (item: any) => item.itemType === "treatment" && item.clinicId === clinicId
      ),
    }));
    const allItems = itemsByOrder.flatMap((o) => o.items);
    const [pricingMap, clinicEmails] = await Promise.all([
      loadPlanPricing(allItems),
      loadClinicEmails(allItems),
    ]);

    const rows: TreatmentCommissionRow[] = [];
    for (const { order, items } of itemsByOrder) {
      for (const item of items) {
        const record = recordMap.get(`${order._id}_${item.id}`);
        rows.push(
          buildRow(
            order,
            item,
            record,
            getPlanPricing(pricingMap, item),
            clinicEmails.get(String(item.clinicId))
          )
        );
      }
    }

    return res.json(rows);
  } catch (err: any) {
    console.error("❌ Error fetching clinic treatment commissions:", err.message);
    return res.status(500).json({ message: "Failed to fetch treatment commissions" });
  }
});

/** ✅ ADMIN: Upsert the manual-entry fields for one treatment booking row —
 * clinic payable amount, adjustment, settlement status/date, comments. */
router.put("/:orderId/:itemId", async (req: Request, res: Response) => {
  try {
    const { orderId, itemId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const order = await Order.findById(orderId).populate("userId", "name email contactNo");
    if (!order) return res.status(404).json({ message: "Order not found" });

    const item = order.products.find(
      (p: any) => p.id === itemId && p.itemType === "treatment"
    );
    if (!item) {
      return res.status(404).json({ message: "Treatment line item not found on this order" });
    }

    const {
      clinicPayableAmount,
      gstPercent,
      adjustmentAmount,
      settlementStatus,
      settlementDate,
      comments,
    } = req.body || {};

    const update: Record<string, unknown> = { clinicId: item.clinicId };
    if (clinicPayableAmount !== undefined) {
      const parsed = Number(clinicPayableAmount);
      update.clinicPayableAmount = Number.isFinite(parsed) ? parsed : 0;
    }
    if (gstPercent !== undefined && gstPercent !== null && gstPercent !== "") {
      const parsed = Number(gstPercent);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return res.status(400).json({ message: "GST % must be between 0 and 100" });
      }
      update.gstPercent = parsed;
    }
    if (adjustmentAmount !== undefined) {
      const parsed = Number(adjustmentAmount);
      update.adjustmentAmount = Number.isFinite(parsed) ? parsed : 0;
    }
    if (settlementStatus !== undefined) {
      if (!["Pending", "Settled"].includes(settlementStatus)) {
        return res.status(400).json({ message: "Invalid settlement status" });
      }
      update.settlementStatus = settlementStatus;
    }
    if (settlementDate !== undefined) {
      update.settlementDate = settlementDate ? new Date(settlementDate) : null;
    }
    if (comments !== undefined) {
      update.comments = String(comments);
    }

    const record = await TreatmentCommission.findOneAndUpdate(
      { orderId, itemId },
      { $set: update },
      { upsert: true, new: true }
    ).lean();

    const [pricingMap, clinicEmails] = await Promise.all([
      loadPlanPricing([item]),
      loadClinicEmails([item]),
    ]);
    return res.json(
      buildRow(
        order,
        item,
        record as any,
        getPlanPricing(pricingMap, item),
        clinicEmails.get(String(item.clinicId))
      )
    );
  } catch (err: any) {
    console.error("❌ Error updating treatment commission:", err.message);
    return res.status(500).json({ message: "Failed to update treatment commission" });
  }
});

export default router;
