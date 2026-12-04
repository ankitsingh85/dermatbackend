import mongoose from "mongoose";
import User from "../models/user";
import Clinic from "../models/clinic";
import B2BUser from "../models/B2BUser";
import Doctor from "../models/doctor";
import ProductModel from "../models/Products";
import B2BProductModel from "../models/B2BProduct";
import TreatmentPlan from "../models/treatmentplans";
import CourseModel from "../models/course";
import WorkshopTrainingModel from "../models/workshoptraining";
import OnlineConsultationService from "../models/onlineConsultationService";
import Category from "../models/Category";
import B2BCategoryModel from "../models/B2BCategory";
import ServiceCategory from "../models/serviceCategory";
import CourseType from "../models/courseType";
import TrainingType from "../models/trainingType";

export const GST_NUMBER_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Normalises an optional GSTIN from a checkout form: "" when blank,
 * null when it is not a valid GSTIN. */
export const cleanGstNumber = (value: unknown): string | null => {
  const v = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  if (!v) return "";
  return GST_NUMBER_REGEX.test(v) ? v : null;
};

const SECTION_LABEL: Record<string, string> = {
  product: "Product",
  treatment: "Treatment",
  b2b: "B2B Product",
  consultation: "Online Consultation",
  course: "Course",
  workshop: "Workshop",
  clinicSubscription: "Clinic Subscription",
  hiringFee: "Hiring Fee",
  onlinetest: "Online Test",
};

type ItemCategory = { id: string | null; name: string };

const isObjectId = (id: string) => /^[a-f0-9]{24}$/i.test(id) && mongoose.Types.ObjectId.isValid(id);
const refId = (v: any) => (v && typeof v === "object" ? String(v._id || "") : String(v || ""));
const byName = (docs: any[], idOf: (d: any) => string) =>
  new Map(docs.map((d) => [String(d.name).trim().toLowerCase(), idOf(d)]));

/** Adds to every transaction row:
 *  - section: Product / Treatment / Online Consultation / ...
 *  - buyerCode: patientId, clinic CUC, B2B user ID or doctor code
 *  - buyerGstNumber: GSTIN entered at checkout, else the clinic's / B2B
 *    account's GST number on file
 *  - itemCategories: [{id, name}] of the items bought (from each item's
 *    category list, matched to that section's category master) */
export const attachTransactionDetails = async <T extends Record<string, any>>(rows: T[]) => {
  // ---------- buyers ----------
  const buyerIds: Record<string, Set<string>> = {
    user: new Set(),
    clinic: new Set(),
    b2buser: new Set(),
    doctor: new Set(),
  };
  const buyerOf = (row: any): { type: string; id: string } => {
    const type = row.ownerType === "clinic" || row.ownerType === "b2buser" || row.ownerType === "doctor"
      ? row.ownerType
      : "user";
    const field = type === "clinic" ? "clinicId" : type === "b2buser" ? "b2bUserId" : type === "doctor" ? "doctorId" : "userId";
    return { type, id: refId(row[field]) };
  };
  for (const row of rows) {
    const b = buyerOf(row);
    if (isObjectId(b.id)) buyerIds[b.type].add(b.id);
  }
  const list = (k: string) => Array.from(buyerIds[k]);
  const [users, clinics, b2bUsers, doctors] = await Promise.all([
    buyerIds.user.size ? User.find({ _id: { $in: list("user") } }).select("patientId").lean() : [],
    buyerIds.clinic.size ? Clinic.find({ _id: { $in: list("clinic") } }).select("cuc gstNumber").lean() : [],
    buyerIds.b2buser.size
      ? B2BUser.find({ _id: { $in: list("b2buser") } }).select("b2bUserId gstNumber").lean()
      : [],
    buyerIds.doctor.size ? Doctor.find({ _id: { $in: list("doctor") } }).select("doctorCode").lean() : [],
  ]);
  const buyerInfo = new Map<string, { code?: string; gst?: string }>();
  for (const u of users as any[]) buyerInfo.set(`user:${u._id}`, { code: u.patientId });
  for (const c of clinics as any[]) buyerInfo.set(`clinic:${c._id}`, { code: c.cuc, gst: c.gstNumber });
  for (const b of b2bUsers as any[]) buyerInfo.set(`b2buser:${b._id}`, { code: b.b2bUserId, gst: b.gstNumber });
  for (const d of doctors as any[]) buyerInfo.set(`doctor:${d._id}`, { code: d.doctorCode });

  // ---------- items ----------
  const lineInfo = await resolveItemCategories(
    rows.map((row) =>
      row.category === "clinicSubscription" || row.category === "hiringFee" || row.category === "onlinetest"
        ? []
        : row.products || []
    )
  );

  return rows.map((row, rowIndex) => {
    const buyer = buyerOf(row);
    const info = buyerInfo.get(`${buyer.type}:${buyer.id}`) || {};

    let category = row.category;
    let itemCategories: ItemCategory[] = [];
    let itemsMissing = false;
    const lines = lineInfo[rowIndex];

    // One entry per item bought: readable code, name, count, unit price
    // paid, MRP and the discount off MRP. Without a known MRP, MRP = price.
    const lineItems = (row.products || []).map((p: any, i: number) => {
      const quantity = Number(p.quantity) || 1;
      const unitPrice = Number(p.price) || 0;
      const l = lines[i];
      const code =
        row.category === "hiringFee"
          ? row.hiringMeta?.requestNumber || null
          : row.category === "onlinetest"
          ? row.onlineTestMeta?.reportId || null
          : row.category === "clinicSubscription"
          ? null
          : l?.code || null;
      const mrp = l?.mrp != null && l.mrp > 0 ? Math.max(l.mrp, unitPrice) : unitPrice;
      const rate = row.lineGstRates?.[i];
      return {
        code,
        name: p.name,
        quantity,
        unitPrice,
        mrp,
        discount: round2((mrp - unitPrice) * quantity),
        hsnCode: p.hsnCode || row.lineHsnCodes?.[i] || l?.hsn || null,
        gstRate: typeof rate === "number" ? rate : null,
      };
    });
    const mrpTotal = round2(lineItems.reduce((s: number, l: any) => s + l.mrp * l.quantity, 0));
    const mrpDiscount = round2(lineItems.reduce((s: number, l: any) => s + l.discount, 0));
    const itemCount = lineItems.reduce((s: number, l: any) => s + l.quantity, 0);
    if (row.category === "clinicSubscription") itemCategories = [{ id: null, name: "Clinic Subscription Plan" }];
    else if (row.category === "hiringFee") itemCategories = [{ id: null, name: "Hiring Fee" }];
    else if (row.category === "onlinetest") {
      itemCategories = [
        { id: null, name: row.onlineTestMeta?.testType === "skin" ? "Skin Assessment" : "Hair Assessment" },
      ];
    }
    else {
      const seen = new Set<string>();
      for (const l of lines) {
        for (const c of l.categories) {
          const key = c.name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          itemCategories.push(c);
        }
      }
      itemsMissing = lines.length > 0 && lines.every((l) => l.kind === null);
      // Some older orders saved a course/workshop without its "course:" /
      // "workshop:" tag, so they were filed under Product. Correct the
      // section when every item turns out to be a course or workshop.
      if (category === "product" && lines.length > 0) {
        if (lines.every((l) => l.kind === "workshop")) category = "workshop";
        else if (lines.every((l) => l.kind === "course")) category = "course";
      }
    }

    // ---- payment ----
    const razorpayPaymentId: string | null =
      row.razorpayPaymentId || row.hiringMeta?.razorpayPaymentId || null;
    // Money actually received through Razorpay (offline / admin-recorded
    // payments have no Razorpay payment id).
    const paidOnline = razorpayPaymentId ? Number(row.totalAmount) || 0 : 0;

    // ---- delivery (physical product orders only) ----
    const isPhysical =
      (category === "product" || category === "b2b") &&
      (row.products || []).every((p: any) => !p.itemType || p.itemType === "product") &&
      !lines.some((l) => l.kind === "course" || l.kind === "workshop");
    const shipment = row.shipment || null;
    let deliveryStatus: string;
    if (!isPhysical) deliveryStatus = "Not applicable";
    else if (String(row.status || "").toLowerCase() === "cancelled") deliveryStatus = "Cancelled";
    else if (shipment?.deliveredAt) deliveryStatus = "Delivered";
    else if (shipment?.status) deliveryStatus = titleCase(shipment.status);
    else if (shipment?.error) deliveryStatus = "Shipment failed";
    else if (shipment?.awbCode) deliveryStatus = "Shipment created";
    else if (String(row.status || "").toLowerCase() === "delivered") deliveryStatus = "Delivered";
    else deliveryStatus = "Not shipped yet";

    const a = row.address || {};
    const structured = [a.line1, a.city, a.state, a.pincode].filter(Boolean).join(", ");
    const deliveryAddress: string | null =
      row.category === "clinicSubscription" || row.category === "hiringFee" || row.category === "onlinetest"
        ? null
        : String(a.address || structured || "")
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .join(", ") || null;

    // Clinic involved: the buying clinic, or the clinic chosen for a treatment.
    const clinicNames = new Set<string>();
    if (buyer.type === "clinic" && row.clinicId?.clinicName) clinicNames.add(row.clinicId.clinicName);
    for (const p of row.products || []) if (p?.itemType === "treatment" && p.clinicName) clinicNames.add(p.clinicName);

    return {
      ...row,
      category,
      section: SECTION_LABEL[category] || category,
      clinicName: Array.from(clinicNames).join(", ") || null,
      // Same number as the downloadable invoice; dated when the purchase was made.
      // Free tests have nothing to invoice.
      invoiceNumber: row.category === "onlinetest" ? null : `INV-${String(row._id).slice(-8).toUpperCase()}`,
      invoiceDate: row.category === "onlinetest" ? null : row.createdAt,
      razorpayPaymentId,
      paidOnline,
      deliveryStatus,
      delivery: isPhysical
        ? {
            courier: shipment?.courierName || null,
            awbCode: shipment?.awbCode || null,
            trackingUrl: shipment?.trackingUrl || null,
            deliveredAt: shipment?.deliveredAt || null,
            lastUpdate: shipment?.lastSyncedAt || null,
            error: shipment?.error || null,
          }
        : null,
      deliveryAddress,
      deliveryAddressType: deliveryAddress ? a.type || null : null,
      buyerCode: info.code || null,
      buyerGstNumber: row.buyerGstNumber || info.gst || null,
      itemCategories,
      itemsMissing,
      lineItems,
      itemCount,
      mrpTotal,
      mrpDiscount,
    };
  });
};

type ItemKind = "product" | "b2bproduct" | "treatment" | "course" | "workshop" | "consultation";
export type LineCategoryInfo = {
  kind: ItemKind | null;
  categories: ItemCategory[];
  // Readable item ID (SKU / TUC / course, workshop or service code) and MRP.
  code?: string | null;
  mrp?: number | null;
  hsn?: string | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

// "IN TRANSIT" -> "In Transit"
const titleCase = (s: string) =>
  String(s)
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());

/** Finds the item behind each order line and its categories as {id, name}.
 * Lines that already carry saved `categories` (snapshotted at purchase)
 * keep them. The id's "course:"/"workshop:" tag and itemType are only
 * hints: every catalog is searched, because some older orders saved a
 * course/workshop id with no tag. kind is null when the item no longer
 * exists. */
export const resolveItemCategories = async (groups: any[][]): Promise<LineCategoryInfo[][]> => {
  const parse = (line: any) => {
    const raw = String(line?.id || "");
    const hint: ItemKind = raw.startsWith("course:")
      ? "course"
      : raw.startsWith("workshop:")
      ? "workshop"
      : line?.itemType === "treatment"
      ? "treatment"
      : line?.itemType === "consultation"
      ? "consultation"
      : "product";
    return { hint, id: raw.replace(/^(course|workshop):/, "") };
  };

  const allIds = new Set<string>();
  for (const lines of groups) {
    for (const line of lines) {
      if (Array.isArray(line?.categories) && line.categories.length && line.itemCode) continue;
      const { id } = parse(line);
      if (isObjectId(id)) allIds.add(id);
    }
  }
  const idList = Array.from(allIds);
  const find = (Model: any, select: string) =>
    idList.length ? Model.find({ _id: { $in: idList } }).select(select).lean() : Promise.resolve([]);

  const [products, b2bProducts, plans, courses, workshops, consultations, cats, b2bCats, serviceCats, courseTypes, trainingTypes] =
    await Promise.all([
      find(ProductModel, "category productSKU mrpPrice hsnCode"),
      find(B2BProductModel, "category sku mrp hsnCode"),
      find(TreatmentPlan, "serviceCategory tuc mrp"),
      find(CourseModel, "courseType courseUniqueCode feesInr hsnCode"),
      find(WorkshopTrainingModel, "trainingType trainingUniqueCode feesInr hsnCode"),
      find(OnlineConsultationService, "serviceType serviceCode consultationFee"),
      idList.length ? Category.find().select("id name").lean() : [],
      idList.length ? B2BCategoryModel.find().select("name code").lean() : [],
      idList.length ? ServiceCategory.find().select("name code").lean() : [],
      idList.length ? CourseType.find().select("id name").lean() : [],
      idList.length ? TrainingType.find().select("id name").lean() : [],
    ]);

  const catId = byName(cats as any[], (d) => d.id || String(d._id));
  const b2bCatId = byName(b2bCats as any[], (d) => d.code || String(d._id));
  const serviceCatId = byName(serviceCats as any[], (d) => d.code || String(d._id));
  const courseTypeId = byName(courseTypes as any[], (d) => d.id || String(d._id));
  const trainingTypeId = byName(trainingTypes as any[], (d) => d.id || String(d._id));
  const named = (names: any, idMap: Map<string, string>): ItemCategory[] =>
    (Array.isArray(names) ? names : names ? [names] : [])
      .map((n: any) => String(n || "").trim())
      .filter(Boolean)
      .map((name: string) => ({ id: idMap.get(name.toLowerCase()) || null, name }));

  // id -> every catalog it was found in (ids are unique across collections
  // in practice, but the hinted kind wins if not).
  type Hit = { categories: ItemCategory[]; code: string | null; mrp: number | null; hsn: string | null };
  const found = new Map<string, Partial<Record<ItemKind, Hit>>>();
  const put = (id: any, kind: ItemKind, categories: ItemCategory[], code: any, mrp: any, hsn?: any) => {
    const key = String(id);
    const m = Number(mrp);
    found.set(key, {
      ...(found.get(key) || {}),
      [kind]: {
        categories,
        code: code ? String(code) : null,
        mrp: Number.isFinite(m) && m > 0 ? m : null,
        hsn: hsn ? String(hsn) : null,
      },
    });
  };
  for (const p of products as any[]) {
    put(p._id, "product", named(p.category, catId), p.productSKU, p.mrpPrice, p.hsnCode);
  }
  for (const p of b2bProducts as any[]) put(p._id, "b2bproduct", named(p.category, b2bCatId), p.sku, p.mrp, p.hsnCode);
  for (const p of plans as any[]) put(p._id, "treatment", named(p.serviceCategory, serviceCatId), p.tuc, p.mrp);
  for (const c of courses as any[]) {
    put(c._id, "course", named(c.courseType, courseTypeId), c.courseUniqueCode, c.feesInr, c.hsnCode);
  }
  for (const w of workshops as any[]) {
    put(w._id, "workshop", named(w.trainingType, trainingTypeId), w.trainingUniqueCode, w.feesInr, w.hsnCode);
  }
  for (const c of consultations as any[]) {
    put(
      c._id,
      "consultation",
      c.serviceType ? [{ id: c.serviceCode || null, name: c.serviceType }] : [],
      c.serviceCode,
      c.consultationFee
    );
  }

  return groups.map((lines) =>
    lines.map((line): LineCategoryInfo => {
      if (Array.isArray(line?.categories) && line.categories.length && line.itemCode) {
        return {
          kind: line.categoryKind || parse(line).hint,
          categories: line.categories,
          code: line.itemCode,
          mrp: typeof line.mrp === "number" ? line.mrp : null,
          hsn: line.hsnCode || null,
        };
      }
      const { hint, id } = parse(line);
      const hit = found.get(id);
      if (!hit) {
        return {
          kind: null,
          categories: [],
          code: line?.itemCode || null,
          mrp: line?.mrp ?? null,
          hsn: line?.hsnCode || null,
        };
      }
      const order: ItemKind[] =
        hint === "product"
          ? ["product", "b2bproduct", "workshop", "course", "treatment", "consultation"]
          : [hint, "product", "b2bproduct", "workshop", "course", "treatment", "consultation"];
      const kind = order.find((k) => hit[k]) || null;
      const h = kind ? hit[kind] : undefined;
      return {
        kind,
        categories: h?.categories || [],
        code: h?.code ?? null,
        mrp: h?.mrp ?? null,
        hsn: line?.hsnCode || h?.hsn || null,
      };
    })
  );
};

/** For order creation: each line with its categories and item kind saved,
 * so later catalog edits/deletes don't empty the Transactions columns.
 * Best-effort — returns the lines unchanged on any failure. */
export const withCategorySnapshot = async (lines: any[]) => {
  try {
    const clean = lines.map((l) => {
      const { categories: _c, categoryKind: _k, itemCode: _ic, mrp: _m, ...rest } = l || {};
      return rest;
    });
    const [info] = await resolveItemCategories([clean]);
    return clean.map((l, i) =>
      info[i].kind
        ? {
            ...l,
            categories: info[i].categories,
            categoryKind: info[i].kind,
            itemCode: info[i].code || undefined,
            mrp: info[i].mrp ?? undefined,
            hsnCode: l.hsnCode || info[i].hsn || undefined,
          }
        : l
    );
  } catch (err: any) {
    console.error("⚠️ Could not record item categories on order lines:", err?.message);
    return lines;
  }
};
