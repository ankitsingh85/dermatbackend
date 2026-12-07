/**
 * Order <-> Shiprocket orchestration.
 *
 * Flow for a paid product order:
 *   1. createAdhocOrder   -> Shiprocket order + shipment id
 *   2. assignAwb          -> courier + AWB (tracking number); charges wallet
 *   3. generatePickup     -> courier pickup scheduled
 *   4. generateLabel      -> printable shipping label
 * Every step saves its progress on order.shipment, so a failed step (e.g.
 * low wallet balance) can be retried from the admin panel without
 * re-creating the earlier steps. Status then moves via the webhook or a
 * manual "refresh tracking".
 */
import mongoose from "mongoose";
import Order, { IOrderShipment, IShipmentEvent } from "../models/order";
import DoctorOrder from "../models/doctorOrder";
import Doctor from "../models/doctor";
import User from "../models/user";
import Clinic from "../models/clinic";
import B2BUser from "../models/B2BUser";
import Product from "../models/Products";
import B2BProduct from "../models/B2BProduct";
import {
  ShiprocketError,
  assignAwb,
  cancelOrders,
  checkServiceability,
  createAdhocOrder,
  generateLabel,
  generatePickup,
  getPickupLocations,
  isShiprocketConfigured,
  publicTrackingUrl,
  trackByAwb,
  trackByShipment,
} from "./shiprocket";

const envNumber = (key: string, fallback: number) => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const shippingDefaults = () => ({
  weightKg: envNumber("SHIPROCKET_DEFAULT_WEIGHT_KG", 0.5),
  lengthCm: envNumber("SHIPROCKET_DEFAULT_LENGTH_CM", 15),
  breadthCm: envNumber("SHIPROCKET_DEFAULT_BREADTH_CM", 12),
  heightCm: envNumber("SHIPROCKET_DEFAULT_HEIGHT_CM", 10),
});

export const pickupLocationName = () =>
  (process.env.SHIPROCKET_PICKUP_LOCATION || "Primary").trim();

/* ------------------------------------------------------------------ */
/* Eligibility                                                         */
/* ------------------------------------------------------------------ */

const NON_SHIPPABLE_ITEM_TYPES = new Set(["treatment", "consultation"]);

/** Physical line items only — skips treatments, consultations, and the
 * course/workshop items that are identified by their id prefix. */
export const getShippableItems = (order: any) =>
  (Array.isArray(order?.products) ? order.products : []).filter((item: any) => {
    const type = String(item?.itemType || "product").toLowerCase();
    const id = String(item?.id || "");
    return (
      !NON_SHIPPABLE_ITEM_TYPES.has(type) &&
      !id.startsWith("course:") &&
      !id.startsWith("workshop:")
    );
  });

export const getShippingIneligibilityReason = (order: any): string | null => {
  if (!order) return "Order not found";
  const orderType = String(order.orderType || "product").toLowerCase();
  if (orderType === "treatment" || orderType === "consultation") {
    return "Treatment and consultation bookings are not shipped";
  }
  if (String(order.address?.type || "") === "Other") {
    return "This order has no delivery address";
  }
  if (getShippableItems(order).length === 0) {
    return "This order has no physical items to ship";
  }
  if (order.paymentStatus && order.paymentStatus !== "success") {
    return "Only paid orders can be shipped";
  }
  if (order.status === "Cancelled") return "This order is cancelled";
  if (order.status === "Delivered") return "This order is already delivered";
  return null;
};

/* ------------------------------------------------------------------ */
/* Address                                                             */
/* ------------------------------------------------------------------ */

const digitsOnly = (value: unknown) => String(value ?? "").replace(/\D/g, "");

/** Orders live in two collections: Order (users, clinics, B2B users) and
 * DoctorOrder. Order ids are unique ObjectIds, so look in both. */
export const findShippableOrder = async (orderId: string) =>
  (await Order.findById(orderId)) || (await DoctorOrder.findById(orderId));

const resolveBuyer = async (order: any) => {
  if (order.ownerType === "doctor" && order.doctorId) {
    const doctor: any = await Doctor.findById(order.doctorId)
      .select("firstName lastName email phone")
      .lean();
    return doctor
      ? {
          name: `${doctor.firstName || ""} ${doctor.lastName || ""}`.trim(),
          email: doctor.email,
          phone: doctor.phone,
        }
      : null;
  }
  if (order.ownerType === "clinic" && order.clinicId) {
    const clinic: any = await Clinic.findById(order.clinicId)
      .select("clinicName email contactNumber")
      .lean();
    return clinic
      ? { name: clinic.clinicName, email: clinic.email, phone: clinic.contactNumber }
      : null;
  }
  if (order.ownerType === "b2buser" && order.b2bUserId) {
    const b2b: any = await B2BUser.findById(order.b2bUserId)
      .select("name email contactNo")
      .lean();
    return b2b ? { name: b2b.name, email: b2b.email, phone: b2b.contactNo } : null;
  }
  if (order.userId) {
    const user: any = await User.findById(order.userId).select("name email contactNo").lean();
    return user ? { name: user.name, email: user.email, phone: user.contactNo } : null;
  }
  return null;
};

/** Older orders only stored one text line, formatted by the address page
 * as "house, street, area, district, state, pincode". */
const parseAddressText = (text: string) => {
  const parts = String(text || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const pincodeMatch = String(text || "").match(/\b\d{6}\b(?!.*\b\d{6}\b)/);
  const pincode = pincodeMatch ? pincodeMatch[0] : "";

  if (parts.length >= 4 && digitsOnly(parts[parts.length - 1]) === pincode && pincode) {
    return {
      line1: parts.slice(0, -3).join(", "),
      city: parts[parts.length - 3],
      state: parts[parts.length - 2],
      pincode,
    };
  }
  return { line1: parts.filter((p) => digitsOnly(p) !== pincode).join(", "), city: "", state: "", pincode };
};

const resolveShippingAddress = async (order: any) => {
  const stored = order.address || {};
  const parsed = parseAddressText(stored.address);
  const buyer = await resolveBuyer(order);

  const name = String(stored.fullName || buyer?.name || "").trim();
  const phone = digitsOnly(stored.phone || buyer?.phone).slice(-10);
  const line1 = String(stored.line1 || parsed.line1 || "").trim();
  const city = String(stored.city || parsed.city || "").trim();
  const state = String(stored.state || parsed.state || "").trim();
  const pincode = digitsOnly(stored.pincode || parsed.pincode).slice(0, 6);
  const email = String(buyer?.email || process.env.EMAIL_USER || "").trim();

  const missing: string[] = [];
  if (!name) missing.push("customer name");
  if (phone.length !== 10) missing.push("10-digit phone number");
  if (!line1) missing.push("address line");
  if (!city) missing.push("city");
  if (!state) missing.push("state");
  if (pincode.length !== 6) missing.push("6-digit pincode");
  if (missing.length) {
    throw new ShiprocketError(
      `Delivery address is incomplete (missing ${missing.join(", ")})`,
      400
    );
  }

  const [firstName, ...rest] = name.split(/\s+/);
  return { firstName, lastName: rest.join(" "), phone, line1, city, state, pincode, email };
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** "YYYY-MM-DD HH:mm" in IST, the format Shiprocket expects. */
const formatOrderDate = (date: Date) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
};

const loadSkuMap = async (items: any[]) => {
  const ids = items.map((i) => String(i.id)).filter((id) => mongoose.isValidObjectId(id));
  const map = new Map<string, { sku?: string; hsn?: string }>();
  if (!ids.length) return map;

  const [products, b2bProducts] = await Promise.all([
    Product.find({ _id: { $in: ids } }).select("productSKU hsnCode").lean(),
    B2BProduct.find({ _id: { $in: ids } }).select("sku hsnCode").lean(),
  ]);
  for (const p of products as any[]) {
    map.set(String(p._id), { sku: p.productSKU, hsn: p.hsnCode });
  }
  for (const p of b2bProducts as any[]) {
    map.set(String(p._id), { sku: p.sku, hsn: p.hsnCode });
  }
  return map;
};

const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err || "Unknown error");

const ensureShipment = (order: any): IOrderShipment => {
  if (!order.shipment) order.shipment = { provider: "shiprocket", attempts: 0 };
  return order.shipment;
};

const isCancelledShipment = (shipment?: IOrderShipment) =>
  String(shipment?.status || "").toUpperCase().includes("CANCEL");

/* ------------------------------------------------------------------ */
/* Status mapping                                                      */
/* ------------------------------------------------------------------ */

/** Moves the order's own status forward from a courier status string. */
const applyCourierStatus = (order: any, rawStatus?: string) => {
  if (!rawStatus) return;
  const shipment = ensureShipment(order);
  shipment.status = rawStatus;

  if (order.status === "Cancelled") return;
  const s = rawStatus.toUpperCase();

  if (s.includes("RTO") || s.includes("UNDELIVERED") || s.includes("LOST")) return;

  if (s.includes("DELIVERED")) {
    order.status = "Delivered";
    if (!shipment.deliveredAt) shipment.deliveredAt = new Date();
    return;
  }
  // "Out for pickup" means the courier hasn't collected it yet.
  if (s.includes("OUT FOR PICKUP")) return;
  if (
    order.status === "Pending" &&
    ["PICKED UP", "SHIPPED", "IN TRANSIT", "OUT FOR DELIVERY", "REACHED"].some((k) =>
      s.includes(k)
    )
  ) {
    order.status = "Shipped";
  }
};

const toEvents = (activities: any[]): IShipmentEvent[] =>
  (Array.isArray(activities) ? activities : [])
    .map((a: any) => {
      const date = a?.date ? new Date(String(a.date).replace(" ", "T")) : undefined;
      return {
        status: String(a?.["sr-status-label"] || a?.status || a?.["sr-status"] || "").trim(),
        activity: String(a?.activity || "").trim(),
        location: String(a?.location || "").trim(),
        date: date && !Number.isNaN(date.getTime()) ? date : undefined,
      };
    })
    .filter((e) => e.status || e.activity)
    .slice(0, 50);

/* ------------------------------------------------------------------ */
/* Public operations                                                   */
/* ------------------------------------------------------------------ */

export interface CreateShipmentOptions {
  weightKg?: number;
  lengthCm?: number;
  breadthCm?: number;
  heightCm?: number;
  courierId?: number;
  assignCourier?: boolean; // default true
  schedulePickup?: boolean; // default true
}

/** Creates (or resumes) the Shiprocket shipment for an order. */
export const createShipmentForOrder = async (
  orderId: string,
  options: CreateShipmentOptions = {}
) => {
  if (!isShiprocketConfigured()) {
    throw new ShiprocketError("Shiprocket is not configured on the server", 500);
  }

  const order: any = await findShippableOrder(orderId);
  const reason = getShippingIneligibilityReason(order);
  if (reason) throw new ShiprocketError(reason, 400);

  const shipment = ensureShipment(order);
  const assignCourier = options.assignCourier !== false;
  const schedulePickup = options.schedulePickup !== false;

  try {
    // Step 1 — create the Shiprocket order (skip if one is already live).
    if (!shipment.srOrderId || isCancelledShipment(shipment)) {
      const defaults = shippingDefaults();
      const items = getShippableItems(order);
      const units = items.reduce((sum: number, i: any) => sum + (Number(i.quantity) || 1), 0);

      const weightKg = options.weightKg || shipment.weightKg || defaults.weightKg * Math.max(1, units);
      const lengthCm = options.lengthCm || shipment.lengthCm || defaults.lengthCm;
      const breadthCm = options.breadthCm || shipment.breadthCm || defaults.breadthCm;
      const heightCm = options.heightCm || shipment.heightCm || defaults.heightCm;

      const address = await resolveShippingAddress(order);
      const skuMap = await loadSkuMap(items);
      const subTotal = items.reduce(
        (sum: number, i: any) => sum + Number(i.price || 0) * (Number(i.quantity) || 1),
        0
      );

      const attempts = (shipment.attempts || 0) + 1;
      // Shiprocket rejects a reused order_id, so retries after a cancel get a suffix.
      const channelOrderId = attempts > 1 ? `${order._id}-${attempts}` : String(order._id);

      const created = await createAdhocOrder({
        order_id: channelOrderId,
        order_date: formatOrderDate(order.createdAt || new Date()),
        pickup_location: pickupLocationName(),
        billing_customer_name: address.firstName,
        billing_last_name: address.lastName,
        billing_address: address.line1,
        billing_city: address.city,
        billing_pincode: address.pincode,
        billing_state: address.state,
        billing_country: "India",
        billing_email: address.email,
        billing_phone: address.phone,
        shipping_is_billing: true,
        order_items: items.map((i: any) => {
          const meta = skuMap.get(String(i.id));
          return {
            name: String(i.name || "Item").slice(0, 200),
            sku: String(meta?.sku || i.id).slice(0, 50),
            units: Number(i.quantity) || 1,
            selling_price: Number(i.price) || 0,
            ...(meta?.hsn ? { hsn: meta.hsn } : {}),
          };
        }),
        payment_method: "Prepaid",
        sub_total: subTotal,
        total_discount: Number(order.discountAmount) || 0,
        length: lengthCm,
        breadth: breadthCm,
        height: heightCm,
        weight: weightKg,
      });

      if (!created?.shipment_id) {
        throw new ShiprocketError(
          (created as any)?.message || "Shiprocket did not return a shipment id",
          502,
          created
        );
      }

      Object.assign(shipment, {
        provider: "shiprocket",
        channelOrderId,
        srOrderId: created.order_id,
        shipmentId: created.shipment_id,
        status: created.status || "NEW",
        awbCode: created.awb_code || undefined,
        courierId: created.courier_company_id || undefined,
        courierName: created.courier_name || undefined,
        labelUrl: undefined,
        pickupScheduledDate: undefined,
        pickupTokenNumber: undefined,
        attempts,
        weightKg,
        lengthCm,
        breadthCm,
        heightCm,
        createdAt: new Date(),
        history: [],
      });
      shipment.error = undefined;
      order.markModified("shipment");
      await order.save();
    }

    // Step 2 — assign courier + AWB.
    if (assignCourier && shipment.shipmentId && !shipment.awbCode) {
      const awb = await assignAwb(shipment.shipmentId, options.courierId);
      const data = awb?.response?.data || {};
      if (Number(awb?.awb_assign_status) !== 1 || !data.awb_code) {
        throw new ShiprocketError(
          data.awb_assign_error || awb?.message || "Courier could not be assigned",
          400,
          awb
        );
      }
      shipment.awbCode = String(data.awb_code);
      shipment.courierId = Number(data.courier_company_id) || shipment.courierId;
      shipment.courierName = data.courier_name || shipment.courierName;
      shipment.trackingUrl = publicTrackingUrl(shipment.awbCode);
      shipment.status = "AWB ASSIGNED";
      shipment.error = undefined;
      order.markModified("shipment");
      await order.save();
    }

    // Step 3 — schedule pickup.
    if (schedulePickup && shipment.awbCode && shipment.shipmentId && !shipment.pickupScheduledDate) {
      const pickup = await generatePickup(shipment.shipmentId);
      const resp = pickup?.response || {};
      if (Number(pickup?.pickup_status) !== 1) {
        throw new ShiprocketError(
          resp?.data || pickup?.message || "Pickup could not be scheduled",
          400,
          pickup
        );
      }
      shipment.pickupScheduledDate = resp.pickup_scheduled_date
        ? String(resp.pickup_scheduled_date)
        : new Date().toISOString();
      shipment.pickupTokenNumber = resp.pickup_token_number
        ? String(resp.pickup_token_number)
        : undefined;
      shipment.status = "PICKUP SCHEDULED";
      shipment.error = undefined;
      order.markModified("shipment");
      await order.save();
    }

    // Step 4 — shipping label (best-effort; can be regenerated later).
    if (shipment.awbCode && shipment.shipmentId && !shipment.labelUrl) {
      try {
        const label = await generateLabel(shipment.shipmentId);
        if (label?.label_url) {
          shipment.labelUrl = label.label_url;
          order.markModified("shipment");
          await order.save();
        }
      } catch (labelErr) {
        console.error("Shiprocket label generation failed:", errorMessage(labelErr));
      }
    }

    return order;
  } catch (err) {
    shipment.error = errorMessage(err);
    order.markModified("shipment");
    await order.save().catch(() => undefined);
    throw err;
  }
};

/** Background hook called right after a paid order is saved. Never throws. */
export const autoCreateShipmentIfEligible = async (orderId: string) => {
  try {
    if (String(process.env.SHIPROCKET_AUTO_CREATE).toLowerCase() !== "true") return;
    if (!isShiprocketConfigured()) return;
    const order: any = await findShippableOrder(orderId);
    if (getShippingIneligibilityReason(order)) return;
    await createShipmentForOrder(orderId);
  } catch (err) {
    console.error(`Shiprocket auto-shipment failed for order ${orderId}:`, errorMessage(err));
  }
};

/** Cancels the Shiprocket order (only possible before the courier picks it up). */
export const cancelShipmentForOrder = async (order: any) => {
  const shipment: IOrderShipment | undefined = order?.shipment;
  if (!shipment?.srOrderId || isCancelledShipment(shipment)) return order;
  await cancelOrders([shipment.srOrderId]);
  shipment.status = "CANCELLED";
  shipment.error = undefined;
  order.markModified("shipment");
  await order.save();
  return order;
};

/** Pulls the latest tracking from Shiprocket and updates the order. */
export const syncShipmentTracking = async (order: any) => {
  const shipment: IOrderShipment | undefined = order?.shipment;
  if (!shipment?.awbCode && !shipment?.shipmentId) return order;

  const raw = shipment.awbCode
    ? await trackByAwb(shipment.awbCode)
    : await trackByShipment(shipment.shipmentId as number);

  // trackByShipment wraps the payload keyed by shipment id.
  const tracking =
    raw?.tracking_data ||
    (shipment.shipmentId ? raw?.[String(shipment.shipmentId)]?.tracking_data : undefined) ||
    {};

  const current = Array.isArray(tracking.shipment_track) ? tracking.shipment_track[0] : undefined;
  const events = toEvents(tracking.shipment_track_activities);

  if (events.length) shipment.history = events;
  if (tracking.etd) shipment.etd = String(tracking.etd);
  if (current?.edd && !shipment.etd) shipment.etd = String(current.edd);
  if (tracking.track_url) shipment.trackingUrl = String(tracking.track_url);
  else if (shipment.awbCode && !shipment.trackingUrl) {
    shipment.trackingUrl = publicTrackingUrl(shipment.awbCode);
  }
  if (current?.courier_name && !shipment.courierName) shipment.courierName = current.courier_name;

  applyCourierStatus(order, current?.current_status || events[0]?.status);
  if (current?.delivered_date && order.status === "Delivered") {
    const delivered = new Date(String(current.delivered_date).replace(" ", "T"));
    if (!Number.isNaN(delivered.getTime())) shipment.deliveredAt = delivered;
  }

  shipment.lastSyncedAt = new Date();
  order.markModified("shipment");
  await order.save();
  return order;
};

/** Applies a Shiprocket tracking webhook payload. Returns the order, or
 * null if the payload doesn't match any of our shipments. */
export const applyShiprocketWebhook = async (payload: any) => {
  const awb = String(payload?.awb || "").trim();
  const channelOrderId = String(payload?.order_id || "").trim();
  const srOrderId = Number(payload?.sr_order_id);

  const or: Record<string, unknown>[] = [];
  if (awb) or.push({ "shipment.awbCode": awb });
  if (channelOrderId) or.push({ "shipment.channelOrderId": channelOrderId });
  if (Number.isFinite(srOrderId) && srOrderId > 0) or.push({ "shipment.srOrderId": srOrderId });
  if (!or.length) return null;

  const order: any =
    (await Order.findOne({ $or: or })) || (await DoctorOrder.findOne({ $or: or }));
  if (!order) return null;

  const shipment = ensureShipment(order);
  if (awb && !shipment.awbCode) {
    shipment.awbCode = awb;
    shipment.trackingUrl = publicTrackingUrl(awb);
  }
  if (payload?.courier_name) shipment.courierName = String(payload.courier_name);
  if (payload?.etd) shipment.etd = String(payload.etd);

  const events = toEvents(payload?.scans);
  if (events.length) shipment.history = events;

  applyCourierStatus(order, payload?.current_status || payload?.shipment_status);
  shipment.lastSyncedAt = new Date();
  order.markModified("shipment");
  await order.save();
  return order;
};

/* ------------------------------------------------------------------ */
/* Serviceability                                                      */
/* ------------------------------------------------------------------ */

let pickupPincodeCache: { value: string; expiresAt: number } | null = null;

const getPickupPincode = async () => {
  if (process.env.SHIPROCKET_PICKUP_PINCODE) return process.env.SHIPROCKET_PICKUP_PINCODE;
  if (pickupPincodeCache && pickupPincodeCache.expiresAt > Date.now()) {
    return pickupPincodeCache.value;
  }
  const locations = await getPickupLocations();
  const match =
    locations.find((l) => l.name.toLowerCase() === pickupLocationName().toLowerCase()) ||
    locations[0];
  if (!match?.pincode) {
    throw new ShiprocketError(
      "No pickup address is set up in Shiprocket yet (Settings -> Pickup Addresses)",
      500
    );
  }
  pickupPincodeCache = { value: match.pincode, expiresAt: Date.now() + 60 * 60 * 1000 };
  return match.pincode;
};

/** Can we deliver to this pincode, and roughly when / at what cost? */
export const getDeliveryEstimate = async (deliveryPincode: string, weightKg?: number) => {
  const pincode = digitsOnly(deliveryPincode).slice(0, 6);
  if (pincode.length !== 6) throw new ShiprocketError("Enter a valid 6-digit pincode", 400);

  const result = await checkServiceability({
    pickupPostcode: await getPickupPincode(),
    deliveryPostcode: pincode,
    weightKg: weightKg || shippingDefaults().weightKg,
  });

  const couriers: any[] = result?.data?.available_courier_companies || [];
  if (!couriers.length) {
    return { serviceable: false, pincode, couriers: [] as any[] };
  }

  const mapped = couriers.map((c) => ({
    courierId: Number(c.courier_company_id),
    courierName: String(c.courier_name || ""),
    rate: Number(c.rate ?? c.freight_charge ?? 0),
    etd: c.etd ? String(c.etd) : undefined,
    estimatedDays: c.estimated_delivery_days ? Number(c.estimated_delivery_days) : undefined,
  }));
  const fastest = [...mapped]
    .filter((c) => c.estimatedDays)
    .sort((a, b) => (a.estimatedDays || 99) - (b.estimatedDays || 99))[0];

  return {
    serviceable: true,
    pincode,
    estimatedDays: fastest?.estimatedDays,
    etd: fastest?.etd,
    couriers: mapped,
  };
};
