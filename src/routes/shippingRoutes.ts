import express, { Request, Response } from "express";
import mongoose from "mongoose";
import Order from "../models/order";
import { adminAuth, optionalAdminAuth, AdminAuthRequest } from "../middleware/authAdmin";
import {
  ShiprocketError,
  generateInvoice,
  generateLabel,
  getPickupLocations,
  isShiprocketConfigured,
} from "../utils/shiprocket";
import {
  applyShiprocketWebhook,
  cancelShipmentForOrder,
  createShipmentForOrder,
  getDeliveryEstimate,
  getShippingIneligibilityReason,
  pickupLocationName,
  shippingDefaults,
  syncShipmentTracking,
  findShippableOrder,
} from "../utils/shipmentService";

const router = express.Router();

// Customer tracking refreshes from Shiprocket at most this often; the
// webhook keeps orders current in between.
const TRACKING_REFRESH_MS = 10 * 60 * 1000;

const sendError = (res: Response, err: unknown, fallback: string) => {
  if (err instanceof ShiprocketError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 500;
    // Shiprocket's own 401/403 means *our* credentials — don't leak that as
    // the caller being unauthorized.
    const safeStatus = status === 401 || status === 403 ? 502 : status;
    return res.status(safeStatus).json({ message: err.message });
  }
  console.error(fallback, err);
  return res.status(500).json({ message: fallback });
};

const loadOrder = async (orderId: string) => {
  if (!mongoose.Types.ObjectId.isValid(orderId)) return null;
  return findShippableOrder(orderId);
};

const parsePositive = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Shape returned to the frontend — never includes internal-only fields. */
const shipmentView = (order: any) => ({
  orderId: String(order._id),
  orderStatus: order.status,
  shippable: !getShippingIneligibilityReason(order) || Boolean(order.shipment?.srOrderId),
  ineligibleReason: getShippingIneligibilityReason(order),
  shipment: order.shipment || null,
});

/* ================= ADMIN ================= */

/** Config check for the admin panel: are credentials valid, and does the
 * configured pickup location exist in Shiprocket? */
router.get("/config", adminAuth, async (_req, res) => {
  if (!isShiprocketConfigured()) {
    return res.json({ configured: false, message: "Shiprocket credentials missing in server .env" });
  }
  try {
    const locations = await getPickupLocations();
    const configuredName = pickupLocationName();
    const match = locations.find((l) => l.name.toLowerCase() === configuredName.toLowerCase());
    return res.json({
      configured: true,
      authenticated: true,
      pickupLocation: configuredName,
      pickupLocationFound: Boolean(match),
      pickupLocations: locations,
      defaults: shippingDefaults(),
      autoCreate: String(process.env.SHIPROCKET_AUTO_CREATE).toLowerCase() === "true",
    });
  } catch (err) {
    return sendError(res, err, "Failed to reach Shiprocket");
  }
});

/** Create (or resume) the shipment for an order: create order -> assign
 * courier -> schedule pickup -> label. Optional body: weightKg, lengthCm,
 * breadthCm, heightCm, courierId, assignCourier, schedulePickup. */
router.post("/orders/:orderId/create", adminAuth, async (req, res) => {
  try {
    const order = await loadOrder(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    const body = req.body || {};
    const updated = await createShipmentForOrder(String(order._id), {
      weightKg: parsePositive(body.weightKg),
      lengthCm: parsePositive(body.lengthCm),
      breadthCm: parsePositive(body.breadthCm),
      heightCm: parsePositive(body.heightCm),
      courierId: parsePositive(body.courierId),
      assignCourier: body.assignCourier !== false,
      schedulePickup: body.schedulePickup !== false,
    });
    return res.json({ message: "Shipment created", ...shipmentView(updated) });
  } catch (err) {
    // Partial progress is saved on the order; return it with the error.
    const order = await loadOrder(req.params.orderId).catch(() => null);
    if (err instanceof ShiprocketError) {
      const status = err.status === 401 || err.status === 403 ? 502 : err.status || 500;
      return res
        .status(status >= 400 ? status : 500)
        .json({ message: err.message, ...(order ? shipmentView(order) : {}) });
    }
    return sendError(res, err, "Failed to create shipment");
  }
});

/** Regenerate the shipping label PDF link. */
router.post("/orders/:orderId/label", adminAuth, async (req, res) => {
  try {
    const order: any = await loadOrder(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (!order.shipment?.shipmentId || !order.shipment?.awbCode) {
      return res.status(400).json({ message: "Assign a courier before generating a label" });
    }
    const label = await generateLabel(order.shipment.shipmentId);
    if (!label?.label_url) {
      return res.status(502).json({ message: label?.response || "Label not available yet" });
    }
    order.shipment.labelUrl = label.label_url;
    order.markModified("shipment");
    await order.save();
    return res.json({ labelUrl: label.label_url });
  } catch (err) {
    return sendError(res, err, "Failed to generate label");
  }
});

/** Shiprocket invoice PDF link. */
router.post("/orders/:orderId/invoice", adminAuth, async (req, res) => {
  try {
    const order: any = await loadOrder(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (!order.shipment?.srOrderId) {
      return res.status(400).json({ message: "Create the shipment first" });
    }
    const invoice = await generateInvoice(order.shipment.srOrderId);
    if (!invoice?.invoice_url) {
      return res.status(502).json({ message: "Invoice not available yet" });
    }
    order.shipment.invoiceUrl = invoice.invoice_url;
    order.markModified("shipment");
    await order.save();
    return res.json({ invoiceUrl: invoice.invoice_url });
  } catch (err) {
    return sendError(res, err, "Failed to generate invoice");
  }
});

/** Cancel the Shiprocket shipment (before courier pickup). Does not cancel
 * the order itself — use the order status for that. */
router.post("/orders/:orderId/cancel", adminAuth, async (req, res) => {
  try {
    const order = await loadOrder(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (!(order as any).shipment?.srOrderId) {
      return res.status(400).json({ message: "No shipment to cancel" });
    }
    const updated = await cancelShipmentForOrder(order);
    return res.json({ message: "Shipment cancelled", ...shipmentView(updated) });
  } catch (err) {
    return sendError(res, err, "Failed to cancel shipment");
  }
});

/* ================= ADMIN + OWNER ================= */

/** Tracking for an order. Admin (Bearer token) or the order's owner (same
 * identity headers as GET /api/orders/my). Add ?refresh=true to force a
 * fresh pull from Shiprocket. */
router.get("/orders/:orderId/track", optionalAdminAuth, async (req: AdminAuthRequest, res) => {
  try {
    const order: any = await loadOrder(req.params.orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (!req.admin) {
      const userId = req.headers["x-user-id"] as string;
      const clinicId = req.headers["x-clinic-id"] as string;
      const b2bUserId = req.headers["x-b2buser-id"] as string;
      const doctorId = req.headers["x-doctor-id"] as string;
      const isOwner =
        (doctorId && String(order.doctorId) === String(doctorId)) ||
        (userId && String(order.userId) === String(userId)) ||
        (clinicId && String(order.clinicId) === String(clinicId)) ||
        (b2bUserId && String(order.b2bUserId) === String(b2bUserId));
      if (!isOwner) return res.status(403).json({ message: "Not your order" });
    }

    const shipment = order.shipment;
    const stale =
      !shipment?.lastSyncedAt ||
      Date.now() - new Date(shipment.lastSyncedAt).getTime() > TRACKING_REFRESH_MS;
    // Admins can always force a refresh; customers at most every 2 minutes.
    const sinceSync = shipment?.lastSyncedAt
      ? Date.now() - new Date(shipment.lastSyncedAt).getTime()
      : Infinity;
    const forceRefresh =
      String(req.query.refresh || "") === "true" && (Boolean(req.admin) || sinceSync > 2 * 60 * 1000);

    if (shipment?.awbCode && order.status !== "Cancelled" && (forceRefresh || stale)) {
      try {
        await syncShipmentTracking(order);
      } catch (syncErr) {
        // Serve the last known tracking rather than failing the page.
        console.error("Shiprocket tracking sync failed:", (syncErr as Error)?.message);
      }
    }

    const view = shipmentView(order);
    if (!req.admin && view.shipment) {
      // Customers don't need internal fields like label/invoice links or raw errors.
      const { labelUrl, invoiceUrl, error, pickupTokenNumber, ...publicShipment } =
        typeof view.shipment.toObject === "function" ? view.shipment.toObject() : view.shipment;
      return res.json({ ...view, shipment: publicShipment });
    }
    return res.json(view);
  } catch (err) {
    return sendError(res, err, "Failed to fetch tracking");
  }
});

/* ================= PUBLIC ================= */

/** Pincode delivery check for checkout / product pages. */
router.get("/serviceability", async (req, res) => {
  try {
    const estimate = await getDeliveryEstimate(
      String(req.query.pincode || ""),
      parsePositive(req.query.weightKg)
    );
    // Rates are our cost — keep them out of the public response.
    return res.json({
      serviceable: estimate.serviceable,
      pincode: estimate.pincode,
      estimatedDays: estimate.estimatedDays,
      etd: estimate.etd,
    });
  } catch (err) {
    return sendError(res, err, "Failed to check delivery availability");
  }
});

/** Shiprocket tracking webhook (Settings -> API -> Webhooks in Shiprocket).
 * Shiprocket sends the token configured there in the x-api-key header.
 * Always answers 200 so Shiprocket doesn't disable the webhook. */
router.post("/webhook", async (req: Request, res: Response) => {
  const expected = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  if (expected && req.headers["x-api-key"] !== expected) {
    return res.status(401).json({ message: "Invalid webhook token" });
  }
  try {
    await applyShiprocketWebhook(req.body);
  } catch (err) {
    console.error("Shiprocket webhook handling failed:", (err as Error)?.message);
  }
  return res.status(200).json({ received: true });
});

export default router;
