import express from "express";
import mongoose from "mongoose";
import Order from "../models/order";
import Coupon from "../models/coupon";
import User from "../models/user";
import B2BUser from "../models/B2BUser";
import Clinic from "../models/clinic";
import ClinicSubscription from "../models/clinicSubscription";
import HiringRequest from "../models/hiringRequest";
import { attachGstBreakdown, lookupLineGst, splitGst } from "../utils/transactionGst";
import { attachTransactionDetails, cleanGstNumber, withCategorySnapshot } from "../utils/transactionDetails";
import DoctorOrder from "../models/doctorOrder";
import Chat from "../models/chat";
import Message from "../models/message";
import Doctor from "../models/doctor";
import OnlineConsultationService from "../models/onlineConsultationService";
import { userAuth, UserAuthRequest } from "../middleware/authUser";
import { sendMail } from "../utils/email";
import {
  buildOrderConfirmationEmail,
  buildClinicTreatmentNotificationEmail,
  buildOrderCancellationEmail,
  buildClinicTreatmentCancellationEmail,
} from "../utils/orderConfirmationEmail";
import { sendTwoFactorOtp, verifyTwoFactorOtp } from "../utils/twoFactorOtp";
import {
  autoCreateShipmentIfEligible,
  cancelShipmentForOrder,
} from "../utils/shipmentService";
// import UserProfile from "../models/userinformation";

const router = express.Router();

const normalizeOrderType = (value: unknown) => {
  const next = String(value || "").toLowerCase();
  if (next === "treatment") return "treatment";
  if (next === "consultation") return "consultation";
  return "product";
};

const hasItemType = (order: any, itemType: "product" | "treatment" | "consultation") => {
  const products = Array.isArray(order?.products) ? order.products : [];
  return products.some(
    (item: any) => String(item?.itemType || "").toLowerCase() === itemType
  );
};

const hasTreatmentName = (order: any) => {
  const products = Array.isArray(order?.products) ? order.products : [];
  return products.some((item: any) =>
    String(item?.name || "").toLowerCase().includes("treatment")
  );
};

const isLegacyTreatmentOrder = (order: any) => {
  const type = String(order?.address?.type || "").toLowerCase();
  const addressText = String(order?.address?.address || "").toLowerCase().trim();
  const orderName = String(order?.products?.[0]?.name || "").toLowerCase();
  return (
    type === "other" ||
    addressText.includes("treatment booking") ||
    addressText.includes("treatment") ||
    orderName.includes("treatment")
  );
};

const isTreatmentLike = (order: any) => {
  const orderType = normalizeOrderType(order?.orderType);
  return (
    orderType === "treatment" ||
    hasItemType(order, "treatment") ||
    hasTreatmentName(order) ||
    isLegacyTreatmentOrder(order)
  );
};

const isConsultationLike = (order: any) => {
  const orderType = normalizeOrderType(order?.orderType);
  return orderType === "consultation" || hasItemType(order, "consultation");
};

const matchesOrderType = (order: any, requestedType?: string) => {
  if (!requestedType) return true;

  const normalized = normalizeOrderType(requestedType);
  const orderType = normalizeOrderType(order?.orderType);

  if (normalized === "treatment") {
    return isTreatmentLike(order);
  }

  if (normalized === "consultation") {
    return isConsultationLike(order);
  }

  return (
    !isTreatmentLike(order) &&
    !isConsultationLike(order) &&
    (hasItemType(order, "product") || orderType === "product")
  );
};

type TransactionCategory =
  | "product"
  | "treatment"
  | "b2b"
  | "consultation"
  | "course"
  | "workshop";

const hasProductIdPrefix = (order: any, prefix: string) => {
  const products = Array.isArray(order?.products) ? order.products : [];
  return products.some((item: any) => String(item?.id || "").startsWith(prefix));
};

/** B2B is an owner-level split (who bought), checked before the
 * item-level heuristics below (what they bought) — a business account's
 * order belongs in "B2B Product" regardless of how its line items read.
 * Checked by b2bUserId presence rather than ownerType alone — at least
 * one real order has b2bUserId set but ownerType "clinic" (data drifted
 * out of sync somewhere upstream), and the id is the more trustworthy
 * signal of the two since it's a hard reference to a B2BUser document.
 *
 * Consultation is checked before treatment: isTreatmentLike()'s legacy
 * fallback matches any order with address.type "Other" (a pre-orderType
 * signal for old treatment bookings), but online consultation checkout
 * also stamps address.type "Other" ("Online consultation booking — no
 * delivery address required"), so treatment-first order would swallow
 * every real consultation into "Treatment". orderType/itemType
 * "consultation" is an explicit, non-heuristic signal, so it takes
 * priority. Course/Workshop checkout never set a real orderType/itemType
 * (see CartContext), so they're only identifiable by the
 * "course:"/"workshop:" id prefix baked in at add-to-cart time. */
const categorizeOrder = (order: any): TransactionCategory => {
  if (order?.ownerType === "b2buser" || Boolean(order?.b2bUserId)) return "b2b";
  if (isConsultationLike(order)) return "consultation";
  if (isTreatmentLike(order)) return "treatment";
  if (hasProductIdPrefix(order, "course:")) return "course";
  if (hasProductIdPrefix(order, "workshop:")) return "workshop";
  return "product";
};

// Resolves the buyer behind a saved order (by its own stored ownerType and
// id fields) to {name, email, phone} — shared by the cancellation-email
// flow below. Mirrors the inline lookup already used when an order is
// first created, but reads the identity straight off the order document
// instead of request-time variables, so it works for an order fetched
// independently later (e.g. when it's being cancelled).
const resolveOrderRecipient = async (order: {
  ownerType?: string;
  userId?: any;
  clinicId?: any;
  b2bUserId?: any;
}): Promise<{ name?: string; email?: string; phone?: string } | null> => {
  if (order.ownerType === "clinic" && order.clinicId) {
    const clinic = await Clinic.findById(order.clinicId).select("clinicName email contactNumber");
    return clinic ? { name: clinic.clinicName, email: clinic.email, phone: clinic.contactNumber } : null;
  }
  if (order.ownerType === "b2buser" && order.b2bUserId) {
    const b2bUser = await B2BUser.findById(order.b2bUserId).select("name email contactNo");
    return b2bUser ? { name: b2bUser.name, email: b2bUser.email, phone: b2bUser.contactNo } : null;
  }
  if (order.userId) {
    const user = await User.findById(order.userId).select("name email contactNo");
    return user ? { name: user.name, email: user.email, phone: user.contactNo } : null;
  }
  return null;
};

/** ✅ USER: Get the authenticated user's paid, successful consultation service IDs.
 * Auth is verified server-side from the JWT (req.user.id) — never trust a
 * client-supplied user id for this, since it gates access to a paid doctor's
 * video call. */
router.get("/my/consultation-access", userAuth, async (req: UserAuthRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({ message: "Invalid or missing user" });
    }

    const orders = await Order.find({
      userId,
      orderType: "consultation",
      paymentStatus: "success",
    });

    const serviceIds = new Set<string>();
    orders.forEach((order: any) => {
      (order.products || []).forEach((product: any) => {
        if (String(product?.itemType || "").toLowerCase() === "consultation" && product?.id) {
          serviceIds.add(String(product.id));
        }
      });
    });

    return res.status(200).json({ serviceIds: Array.from(serviceIds) });
  } catch (err: any) {
    console.error("❌ Error fetching consultation access:", err.message);
    return res.status(500).json({ message: "Failed to fetch consultation access", error: err.message });
  }
});

/** Checkout: how much of the amount payable is GST, using each item's own
 * GST % (prices are GST-inclusive). Display only — nothing is saved. */
router.post("/gst-preview", async (req, res) => {
  try {
    const items = Array.isArray(req.body?.products) ? req.body.products.slice(0, 200) : [];
    const lines = items.map((p: any) => ({
      id: String(p?.id || ""),
      price: Number(p?.price) || 0,
      quantity: Number(p?.quantity) || 1,
      itemType: p?.itemType,
      clinicId: p?.clinicId,
    }));
    const [rates] = await lookupLineGst([{ lines }]);
    const totalAmount = Number(req.body?.totalAmount);
    const subtotal = lines.reduce((sum: number, l: any) => sum + l.price * l.quantity, 0);
    res.json(
      splitGst(lines, rates.map((r) => r.rate), Number.isFinite(totalAmount) ? totalAmount : subtotal)
    );
  } catch (err: any) {
    res.status(500).json({ message: "Failed to work out GST", error: err.message });
  }
});

/** ✅ Create new order */
router.post("/", async (req, res) => {
  try {
    const {
      userId,
      clinicId,
      b2bUserId,
      products,
      totalAmount,
      couponCode,
      discountAmount,
      address,
      orderType,
      ownerType,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      paymentMethod,
      paymentMethodDetails,
      buyerGstNumber,
    } = req.body;

    if ((!userId && !clinicId && !b2bUserId) || !products || !totalAmount || !address) {
      return res.status(400).json({ message: "All fields are required" });
    }

    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid userId" });
    }

    if (clinicId && !mongoose.Types.ObjectId.isValid(clinicId)) {
      return res.status(400).json({ message: "Invalid clinicId" });
    }

    if (b2bUserId && !mongoose.Types.ObjectId.isValid(b2bUserId)) {
      return res.status(400).json({ message: "Invalid b2bUserId" });
    }

    // const user = await UserProfile.findById(userId);
    // if (!user) return res.status(404).json({ message: "User not found" });

    const resolvedOwnerType =
      ownerType === "clinic" ? "clinic" : ownerType === "b2buser" ? "b2buser" : "user";

    const gstNumber = cleanGstNumber(buyerGstNumber);
    if (gstNumber === null) {
      return res.status(400).json({ message: "Enter a valid GST number, or leave it blank" });
    }

    // Save each line's GST % and HSN code as they are right now, looked up
    // on the server (never taken from the request). Best-effort: a lookup
    // failure leaves them blank and Transactions falls back to the item.
    let productsWithGst = products;
    if (Array.isArray(products)) {
      try {
        const clean = products.map((p: any) => {
          const { gstPercent: _g, hsnCode: _h, ...rest } = p || {};
          return rest;
        });
        const [lineGst] = await lookupLineGst([{ lines: clean }]);
        productsWithGst = clean.map((p: any, i: number) => ({
          ...p,
          gstPercent: lineGst[i].rate,
          hsnCode: lineGst[i].hsnCode,
        }));
      } catch (gstErr: any) {
        console.error("⚠️ Could not record GST on order lines:", gstErr?.message);
      }
    }

    const order = new Order({
      userId: resolvedOwnerType === "user" ? userId || undefined : undefined,
      clinicId: resolvedOwnerType === "clinic" ? clinicId || undefined : undefined,
      b2bUserId: resolvedOwnerType === "b2buser" ? b2bUserId || undefined : undefined,
      ownerType: resolvedOwnerType,
      products: Array.isArray(productsWithGst)
        ? await withCategorySnapshot(productsWithGst)
        : productsWithGst,
      totalAmount,
      couponCode: couponCode ? String(couponCode).trim().toUpperCase() : undefined,
      discountAmount: discountAmount || undefined,
      buyerGstNumber: gstNumber || undefined,
      address,
      orderType: normalizeOrderType(orderType),
      paymentStatus: "success",
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      paymentMethod,
      paymentMethodDetails,
    });

    const savedOrder = await order.save();

    // Hand physical product orders to Shiprocket in the background — never
    // blocks or fails the already-paid order. Failures are saved on
    // order.shipment.error and can be retried from the admin panel.
    autoCreateShipmentIfEligible(String(savedOrder._id));

    // Record usage against the coupon itself so admin-side reporting and
    // the usageLimit check both reflect it. Best-effort — a coupon-tracking
    // hiccup should never block an already-paid order from saving.
    if (savedOrder.couponCode) {
      Coupon.updateOne({ couponCode: savedOrder.couponCode }, { $inc: { timesUsed: 1 } }).catch(
        (err) => console.error("Failed to record coupon usage:", err)
      );
    }

    // Booking-confirmation email — best-effort, never blocks the response
    // for an already-paid order. Covers regular patient ("user") bookings
    // (products, courses, workshops/trainings, treatments, consultations —
    // they all flow through this same route), B2B product purchases, and
    // clinic business purchases; doctor checkouts aren't addressed here.
    const recipientLookup: Promise<{ name?: string; email?: string; phone?: string } | null> | null =
      resolvedOwnerType === "user" && savedOrder.userId
        ? User.findById(savedOrder.userId)
            .select("name email contactNo")
            .then((user) => (user ? { name: user.name, email: user.email, phone: user.contactNo } : null))
        : resolvedOwnerType === "b2buser" && savedOrder.b2bUserId
        ? B2BUser.findById(savedOrder.b2bUserId)
            .select("name email contactNo")
            .then((b2bUser) =>
              b2bUser ? { name: b2bUser.name, email: b2bUser.email, phone: b2bUser.contactNo } : null
            )
        : resolvedOwnerType === "clinic" && savedOrder.clinicId
        ? Clinic.findById(savedOrder.clinicId)
            .select("clinicName email contactNumber")
            .then((clinic) =>
              clinic
                ? { name: clinic.clinicName, email: clinic.email, phone: clinic.contactNumber }
                : null
            )
        : null;

    if (recipientLookup) {
      recipientLookup
        .then((recipient) => {
          if (!recipient?.email) return;

          const { subject, text, html } = buildOrderConfirmationEmail({
            recipientName: recipient.name || "",
            orderId: String(savedOrder._id),
            orderType: savedOrder.orderType,
            items: savedOrder.products.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              price: item.price,
              itemType: item.itemType,
              clinicName: item.clinicName,
              clinicAddress: item.clinicAddress,
            })),
            totalAmount: savedOrder.totalAmount,
            discountAmount: savedOrder.discountAmount,
            couponCode: savedOrder.couponCode,
            createdAt: savedOrder.createdAt || new Date(),
          });

          return sendMail(recipient.email, subject, text, html);
        })
        .catch((err) => console.error("Failed to send booking confirmation email:", err));
    }

    // Notify the clinic(s) picked at checkout (via the clinic-selection
    // step) for any treatment line items in this order — best-effort, same
    // fire-and-forget pattern as the buyer's own confirmation email above.
    // A single order normally books at one clinic, but group by clinicId
    // in case a future cart mixes treatments across clinics.
    const treatmentClinicGroups = new Map<
      string,
      { clinicName?: string; items: typeof savedOrder.products }
    >();
    savedOrder.products.forEach((item) => {
      if (item.itemType === "treatment" && item.clinicId) {
        const group = treatmentClinicGroups.get(item.clinicId) || {
          clinicName: item.clinicName,
          items: [],
        };
        group.items.push(item);
        treatmentClinicGroups.set(item.clinicId, group);
      }
    });

    if (treatmentClinicGroups.size > 0 && recipientLookup) {
      recipientLookup
        .then((buyer) => {
          treatmentClinicGroups.forEach((group, clinicId) => {
            Clinic.findById(clinicId)
              .select("clinicName email")
              .then((clinic) => {
                if (!clinic?.email) return;

                const { subject, text, html } = buildClinicTreatmentNotificationEmail({
                  clinicName: clinic.clinicName || group.clinicName || "",
                  orderId: String(savedOrder._id),
                  patientName: buyer?.name || "",
                  patientEmail: buyer?.email,
                  patientPhone: buyer?.phone,
                  items: group.items.map((item) => ({
                    name: item.name,
                    quantity: item.quantity,
                  })),
                  paymentId: savedOrder.razorpayPaymentId,
                  createdAt: savedOrder.createdAt || new Date(),
                });

                return sendMail(clinic.email, subject, text, html);
              })
              .catch((err) =>
                console.error("Failed to send clinic treatment-booking notification email:", err)
              );
          });
        })
        .catch((err) =>
          console.error("Failed to resolve buyer info for clinic notification email:", err)
        );
    }

    res.status(201).json(savedOrder);
  } catch (err: any) {
    console.error("❌ Error creating order:", err.message);
    res.status(500).json({ message: "Failed to create order", error: err.message });
  }
});

/** ✅ USER: Get orders for logged-in user */
/** ✅ USER: Get orders for logged-in user */
router.get("/my", async (req, res) => {
  try {
    const userId = req.headers["x-user-id"] as string;
    const clinicId = req.headers["x-clinic-id"] as string;
    const b2bUserId = req.headers["x-b2buser-id"] as string;
    const ownerType = String(req.headers["x-owner-type"] || "").toLowerCase();
    const requestedType = req.query.orderType as string | undefined;

    if (!userId && !clinicId && !b2bUserId) {
      return res.status(401).json({ message: "User, clinic, or B2B user ID missing" });
    }

    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    if (clinicId && !mongoose.Types.ObjectId.isValid(clinicId)) {
      return res.status(400).json({ message: "Invalid clinic ID" });
    }

    if (b2bUserId && !mongoose.Types.ObjectId.isValid(b2bUserId)) {
      return res.status(400).json({ message: "Invalid B2B user ID" });
    }

    const query: any = {};
    if (ownerType === "clinic" || clinicId) {
      query.clinicId = clinicId;
    } else if (ownerType === "b2buser" || b2bUserId) {
      query.b2bUserId = b2bUserId;
    } else {
      query.userId = userId;
    }

    const orders = await Order.find(query)
      .populate("userId", "name email")
      .populate("clinicId", "clinicName email address contactNumber")
      .populate("b2bUserId", "name email contactNo")
      .sort({ createdAt: -1 });

    return res
      .status(200)
      .json(requestedType ? orders.filter((order) => matchesOrderType(order, requestedType)) : orders);
  } catch (err: any) {
    console.error("❌ Error fetching orders:", err.message);
    return res.status(500).json({ message: "Failed to fetch orders", error: err.message });
  }
});

/** ✅ CLINIC: Get every treatment booked AT this clinic (i.e. a patient
 * picked this clinic in the clinic-selection step at checkout) — not to be
 * confused with GET /my, which returns orders the clinic itself *bought*
 * as a business account. These are patient-owned orders; the clinic here
 * is just the service provider on one or more treatment line items. */
router.get("/clinic-bookings/:clinicId", async (req, res) => {
  try {
    const { clinicId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(clinicId)) {
      return res.status(400).json({ message: "Invalid clinic ID" });
    }

    const orders = await Order.find({
      products: {
        $elemMatch: { itemType: "treatment", clinicId: String(clinicId) },
      },
    })
      .populate("userId", "name email contactNo")
      .sort({ createdAt: -1 });

    return res.status(200).json(orders);
  } catch (err: any) {
    console.error("❌ Error fetching clinic treatment bookings:", err.message);
    return res
      .status(500)
      .json({ message: "Failed to fetch clinic treatment bookings", error: err.message });
  }
});

const orderHasClinicTreatment = (order: any, clinicId: string) =>
  Array.isArray(order?.products) &&
  order.products.some(
    (item: any) => item?.itemType === "treatment" && String(item?.clinicId) === String(clinicId)
  );

/** ✅ CLINIC: Send an OTP to the patient's own mobile number, as the first
 * step of starting a treatment in person — the clinic reads the number on
 * screen, the patient receives the SMS, and reads the code back to staff. */
router.post("/:orderId/start-treatment/send-otp", async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const clinicId = req.headers["x-clinic-id"] as string;
    if (!clinicId) {
      return res.status(401).json({ message: "Clinic ID missing" });
    }

    const order = await Order.findById(orderId).populate("userId", "name contactNo");
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (!orderHasClinicTreatment(order, clinicId)) {
      return res.status(403).json({ message: "This treatment isn't booked at your clinic" });
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({ message: "This booking has been cancelled" });
    }

    if (order.treatmentStartedAt) {
      return res
        .status(400)
        .json({ message: "Treatment has already been started for this booking" });
    }

    const patient = (order as any).userId;
    const phone = patient?.contactNo;
    if (!phone) {
      return res.status(400).json({ message: "Patient does not have a mobile number on file" });
    }

    const { sessionId } = await sendTwoFactorOtp(phone);

    return res.status(200).json({ message: "OTP sent to patient's mobile number", sessionId });
  } catch (err: any) {
    console.error("❌ Error sending start-treatment OTP:", err.message);
    return res.status(400).json({ message: err.message || "Failed to send OTP" });
  }
});

/** ✅ CLINIC: Verify the OTP the patient read out in person and mark the
 * treatment as started. */
router.post("/:orderId/start-treatment/verify-otp", async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const clinicId = req.headers["x-clinic-id"] as string;
    if (!clinicId) {
      return res.status(401).json({ message: "Clinic ID missing" });
    }

    const { sessionId, otp } = req.body || {};

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (!orderHasClinicTreatment(order, clinicId)) {
      return res.status(403).json({ message: "This treatment isn't booked at your clinic" });
    }

    if (order.treatmentStartedAt) {
      return res
        .status(400)
        .json({ message: "Treatment has already been started for this booking" });
    }

    await verifyTwoFactorOtp(sessionId, otp);

    order.treatmentStartedAt = new Date();
    await order.save();

    return res.status(200).json({ message: "Treatment started", order });
  } catch (err: any) {
    console.error("❌ Error verifying start-treatment OTP:", err.message);
    return res.status(400).json({ message: err.message || "Invalid OTP" });
  }
});

/** ✅ ADMIN: Get all orders (from all users) */
router.get("/all", async (_req, res) => {
  try {
    const requestedType = _req.query.orderType as string | undefined;
    const orders = await Order.find()
      .populate("userId", "name email image")
      .populate("clinicId", "clinicName email address contactNumber")
      .sort({ createdAt: -1 });

    res
      .status(200)
      .json(requestedType ? orders.filter((order) => matchesOrderType(order, requestedType)) : orders);
  } catch (err: any) {
    console.error("❌ Error fetching all orders:", err.message);
    res.status(500).json({ message: "Failed to fetch all orders", error: err.message });
  }
});

/** Clinic subscription purchases don't go through the Order model at all
 * (clinicSubscriptionRoutes.ts writes straight to ClinicSubscription on a
 * verified Razorpay payment), so they're fetched and reshaped into the
 * same { products, totalAmount, paymentStatus, status, category, ... }
 * shape as a regular order here, rather than teaching categorizeOrder()
 * about a collection it was never meant to see. Every historical purchase
 * is included — not just each clinic's latest/current plan — so this is
 * the complete purchase history, add-ons included as their own line items. */
const SUBSCRIPTION_STATUS_LABEL: Record<string, string> = {
  active: "Active",
  paused: "Paused",
  cancelled: "Cancelled",
  expired: "Expired",
};

const subscriptionDisplayStatus = (sub: any): string => {
  if (sub.status === "cancelled" && new Date(sub.endDate).getTime() < Date.now()) {
    return "Expired";
  }
  if (sub.status === "active" && new Date(sub.endDate).getTime() < Date.now()) {
    return "Expired";
  }
  return SUBSCRIPTION_STATUS_LABEL[sub.status] || "Active";
};

const fetchClinicSubscriptionTransactions = async () => {
  // Admin-activated plans are revenue only when admin recorded an amount.
  const subscriptions = await ClinicSubscription.find({
    $or: [{ grantedByAdmin: { $ne: true } }, { amount: { $gt: 0 } }],
  })
    .populate("clinicId", "clinicName email contactNumber")
    .sort({ createdAt: -1 })
    .lean();

  return subscriptions.map((sub: any) => ({
    _id: String(sub._id),
    orderType: "clinic-subscription",
    ownerType: "clinic",
    products: [
      {
        id: String(sub._id),
        name: `${sub.planName} (${sub.billingCycle})`,
        quantity: 1,
        price: sub.planAmount ?? sub.amount,
        itemType: "clinic-subscription",
      },
      ...(Array.isArray(sub.addons)
        ? sub.addons.map((addon: any) => ({
            id: String(addon.addonId || addon.name),
            name: `Add-on: ${addon.name}`,
            quantity: 1,
            price: addon.price,
            itemType: "clinic-subscription-addon",
          }))
        : []),
    ],
    totalAmount: sub.amount,
    paymentStatus: sub.razorpayPaymentId || sub.grantedByAdmin ? "success" : "pending",
    razorpayPaymentId: sub.razorpayPaymentId || undefined,
    paymentMethod: sub.grantedByAdmin ? "offline" : undefined,
    paymentMethodDetails: sub.grantedByAdmin
      ? `Offline — recorded by admin${sub.adminNote ? ` (${sub.adminNote})` : ""}`
      : undefined,
    status: subscriptionDisplayStatus(sub),
    createdAt: sub.createdAt,
    category: "clinicSubscription" as const,
    userId: null,
    clinicId: sub.clinicId || null,
    b2bUserId: null,
    subscriptionMeta: {
      planName: sub.planName,
      addons: Array.isArray(sub.addons)
        ? sub.addons.map((a: any) => ({ name: a.name, price: a.price }))
        : [],
      billingCycle: sub.billingCycle,
      startDate: sub.startDate,
      endDate: sub.endDate,
    },
  }));
};

/** Paid hiring fees as transaction rows (category "hiringFee"). Only paid
 * fees are included — like subscriptions, a row here means money received.
 * The requester's name/email/phone are snapshotted on the request, so they
 * are mapped onto the same owner fields the other rows use. */
const fetchHiringFeeTransactions = async () => {
  const requests = await HiringRequest.find({ "payment.status": "paid" })
    .sort({ "payment.paidAt": -1 })
    .lean();

  return requests.map((r: any) => {
    const contact = {
      _id: String(r.requesterId),
      name: r.requesterName,
      clinicName: r.requesterName,
      email: r.requesterEmail,
      contactNo: r.requesterPhone,
      contactNumber: r.requesterPhone,
    };
    const ownerType =
      r.requesterType === "clinic"
        ? "clinic"
        : r.requesterType === "b2buser"
        ? "b2buser"
        : r.requesterType === "doctor"
        ? "doctor"
        : "user";
    const amount = Number(r.payment?.amount) || 0;
    const role = r.hiringDetails?.roleRequired || "Staff";
    const members = Number(r.hiringDetails?.teamMembersRequired) || 1;
    return {
      _id: String(r._id),
      orderType: "hiring-fee",
      ownerType,
      products: [
        {
          id: String(r._id),
          name: `Hiring fee — ${role} (${members} member${members > 1 ? "s" : ""}) · ${r.requestNumber}`,
          quantity: 1,
          price: amount,
          itemType: "hiring-fee",
        },
      ],
      totalAmount: amount,
      paymentMethod: r.payment?.method || "online",
      paymentMethodDetails: r.payment?.methodDetails,
      paymentStatus: "success",
      status: "Paid",
      createdAt: r.payment?.paidAt || r.updatedAt || r.createdAt,
      category: "hiringFee" as const,
      userId: ownerType === "user" ? contact : null,
      clinicId: ownerType === "clinic" ? contact : null,
      b2bUserId: ownerType === "b2buser" ? contact : null,
      doctorId: ownerType === "doctor" ? contact : null,
      hiringMeta: {
        requestNumber: r.requestNumber,
        requesterType: r.requesterType,
        roleRequired: role,
        razorpayPaymentId: r.payment?.razorpayPaymentId,
        source: r.payment?.source,
      },
    };
  });
};

/** Completed Hair/Skin online tests (user.quizReports) as transaction rows
 * (category "onlinetest"). The tests are free, so each row is ₹0 — listed
 * so admin can see who took which test, when, and open the report. */
const fetchOnlineTestTransactions = async () => {
  const users = await User.find({ "quizReports.0": { $exists: true } })
    .select("name email contactNo quizReports")
    .lean();

  return users.flatMap((u: any) =>
    (u.quizReports || []).map((r: any) => {
      const testLabel = r.testType === "skin" ? "Skin test" : "Hair test";
      return {
        _id: String(r._id || r.reportId),
        orderType: "online-test",
        ownerType: "user",
        products: [
          {
            id: r.reportId,
            name: `${testLabel}${r.profileTitle ? ` — ${r.profileTitle}` : ""}`,
            quantity: 1,
            price: 0,
            itemType: "online-test",
          },
        ],
        totalAmount: 0,
        paymentStatus: "free",
        paymentMethod: "free",
        paymentMethodDetails: "Free online test",
        status: "Completed",
        createdAt: r.completedAt || r.createdAt,
        category: "onlinetest" as const,
        userId: { _id: String(u._id), name: u.name, email: u.email, contactNo: u.contactNo },
        clinicId: null,
        b2bUserId: null,
        onlineTestMeta: {
          reportId: r.reportId,
          testType: r.testType,
          startedAt: r.startedAt,
          completedAt: r.completedAt,
          result: r.profileTitle,
          mainConcerns: r.mainConcerns || [],
          reportUrl: r.fileUrl,
        },
      };
    })
  );
};

/** ✅ ADMIN: Transactions report — every order tagged with a derived
 * `category` (product/treatment/b2b/consultation/course/workshop) plus
 * every clinic subscription purchase (category "clinicSubscription", see
 * fetchClinicSubscriptionTransactions above), so the admin Transactions
 * tab can split revenue by category without re-implementing these
 * heuristics on the frontend. "Online Test" isn't a possible value here —
 * the platform has no purchasable online-test feature yet (no catalog
 * model, no checkout wiring), so that tab is always an empty state on the
 * frontend. */
router.get("/admin/transactions", async (_req, res) => {
  try {
    // b2bUserId is intentionally NOT populated in this query — some
    // orders reference a B2BUser that's since been deleted, and
    // Mongoose's .populate() silently resolves a dangling ref to null,
    // which would erase the very signal categorizeOrder() needs to tell
    // a B2B order apart. The raw id is resolved manually below instead,
    // after categorization has already run on it.
    const orders = await Order.find()
      .populate("userId", "name email contactNo")
      .populate("clinicId", "clinicName email contactNumber")
      .sort({ createdAt: -1 });

    const b2bUserIds = Array.from(
      new Set(
        orders
          .map((order) => (order as any).b2bUserId)
          .filter(Boolean)
          .map((id) => String(id))
      )
    );
    const b2bUsers = b2bUserIds.length
      ? await B2BUser.find({ _id: { $in: b2bUserIds } }).select(
          "name contactPerson email contactNo"
        )
      : [];
    const b2bUserMap = new Map(b2bUsers.map((u) => [String(u._id), u]));

    // Doctors' purchases live in their own collection.
    const doctorOrders = await DoctorOrder.find()
      .populate("doctorId", "title firstName lastName email phone")
      .sort({ createdAt: -1 });

    // Orders only store the code; look up the coupon's ID and name for the
    // Coupon ID / Coupon Name columns. A coupon deleted since keeps its code.
    const couponCodes = Array.from(
      new Set(
        [...orders, ...doctorOrders]
          .map((order) => String((order as any).couponCode || "").trim().toUpperCase())
          .filter(Boolean)
      )
    );
    const coupons = couponCodes.length
      ? await Coupon.find({ couponCode: { $in: couponCodes } })
          .select("couponId couponName couponCode")
          .lean()
      : [];
    const couponMap = new Map(coupons.map((c: any) => [String(c.couponCode).toUpperCase(), c]));

    const withCategory = orders.map((order) => {
      const plain = order.toObject();
      const category = categorizeOrder(plain);
      const rawB2bUserId = (order as any).b2bUserId;
      const code = String(plain.couponCode || "").trim().toUpperCase();
      const coupon: any = code ? couponMap.get(code) : null;
      return {
        ...plain,
        b2bUserId: rawB2bUserId ? b2bUserMap.get(String(rawB2bUserId)) || null : null,
        category,
        couponId: coupon?.couponId || null,
        couponName: coupon?.couponName || null,
      };
    });

    const doctorRows = doctorOrders.map((order) => {
      const plain: any = order.toObject();
      const d: any = plain.doctorId;
      const code = String(plain.couponCode || "").trim().toUpperCase();
      const coupon: any = code ? couponMap.get(code) : null;
      return {
        ...plain,
        ownerType: "doctor",
        userId: null,
        clinicId: null,
        b2bUserId: null,
        doctorId: d
          ? {
              _id: String(d._id),
              name: [d.title, d.firstName, d.lastName].filter(Boolean).join(" "),
              email: d.email,
              contactNo: d.phone,
            }
          : null,
        category: categorizeOrder({ ...plain, ownerType: "doctor", b2bUserId: null }),
        couponId: coupon?.couponId || null,
        couponName: coupon?.couponName || null,
      };
    });

    // For the admin "Online Consultation" transactions tab — which doctor
    // the patient actually connected to, when, and the latest prescription
    // the doctor sent them in that chat. There's no direct order→doctor
    // link in the data model (the doctor is only resolved at "Connect"
    // time, matched against the service's doctor pool) — so it's
    // re-derived the same way: the chat between this patient and any
    // doctor in the ordered service's pool.
    const consultationOrders = withCategory.filter((o) => o.category === "consultation");
    if (consultationOrders.length > 0) {
      const serviceIds = Array.from(
        new Set(
          consultationOrders.flatMap((o: any) =>
            (o.products || [])
              .filter((p: any) => p.itemType === "consultation")
              .map((p: any) => String(p.id))
          )
        )
      );

      const services = serviceIds.length
        ? await OnlineConsultationService.find({ _id: { $in: serviceIds } }).select("doctors")
        : [];
      const serviceDoctorMap = new Map(
        services.map((s: any) => [String(s._id), (s.doctors || []).map((d: any) => String(d))])
      );
      const allDoctorIds = Array.from(
        new Set(services.flatMap((s: any) => (s.doctors || []).map((d: any) => String(d))))
      );
      const userIds = Array.from(
        new Set(
          consultationOrders
            .map((o: any) => String(o.userId?._id || o.userId || ""))
            .filter(Boolean)
        )
      );

      const chats =
        allDoctorIds.length && userIds.length
          ? await Chat.find({
              userId: { $in: userIds },
              doctorId: { $in: allDoctorIds },
              status: { $ne: "declined" },
            })
          : [];

      const doctorIdsFromChats = Array.from(new Set(chats.map((c) => String(c.doctorId))));
      const doctors = doctorIdsFromChats.length
        ? await Doctor.find({ _id: { $in: doctorIdsFromChats } }).select(
            "title firstName lastName doctorCode"
          )
        : [];
      const doctorMap = new Map(doctors.map((d: any) => [String(d._id), d]));

      const chatIds = chats.map((c) => String(c._id));
      const prescriptions = chatIds.length
        ? await Message.find({
            chatId: { $in: chatIds },
            attachmentType: "pdf",
            attachmentName: { $regex: /^Prescription-/ },
          }).sort({ createdAt: -1 })
        : [];
      const latestPrescriptionByChat = new Map<string, any>();
      for (const msg of prescriptions) {
        const key = String(msg.chatId);
        if (!latestPrescriptionByChat.has(key)) latestPrescriptionByChat.set(key, msg);
      }

      for (const order of consultationOrders as any[]) {
        const serviceId = String(
          (order.products || []).find((p: any) => p.itemType === "consultation")?.id || ""
        );
        const doctorPool = serviceDoctorMap.get(serviceId) || [];
        const orderUserId = String(order.userId?._id || order.userId || "");

        // A patient can end up with more than one chat against the same
        // service's doctor pool — e.g. they used the doctor picker to
        // connect with a different doctor on a separate occasion. There's
        // no per-order link to say which chat "belongs" to which order, so
        // every matching connection for this user+service is surfaced
        // rather than arbitrarily picking just one and hiding the rest.
        const matchedChats = chats
          .filter((c) => String(c.userId) === orderUserId && doctorPool.includes(String(c.doctorId)))
          .sort(
            (a, b) =>
              new Date(a.requestedAt || (a as any).createdAt || 0).getTime() -
              new Date(b.requestedAt || (b as any).createdAt || 0).getTime()
          );

        if (matchedChats.length === 0) continue;

        order.connections = matchedChats.map((chat) => {
          const doctor = doctorMap.get(String(chat.doctorId));
          const prescription = latestPrescriptionByChat.get(String(chat._id));
          return {
            doctorId: doctor?._id ? String(doctor._id) : null,
            doctorCode: doctor?.doctorCode || null,
            doctorName: doctor
              ? [doctor.title, doctor.firstName, doctor.lastName].filter(Boolean).join(" ")
              : null,
            connectedAt: chat.requestedAt || (chat as any).createdAt || null,
            prescriptionUrl: prescription?.attachmentUrl || null,
            prescriptionDate: prescription?.createdAt || null,
          };
        });

        // Flat fields kept for simple consumers (e.g. a quick CSV column) —
        // the first connection by time.
        order.connectedDoctor = order.connections[0]?.doctorName || null;
        order.connectedAt = order.connections[0]?.connectedAt || null;
        order.prescriptionUrl = order.connections[0]?.prescriptionUrl || null;
        order.prescriptionDate = order.connections[0]?.prescriptionDate || null;
      }
    }

    const subscriptionTransactions = await fetchClinicSubscriptionTransactions();
    const hiringFeeTransactions = await fetchHiringFeeTransactions();
    const onlineTestTransactions = await fetchOnlineTestTransactions();

    const combined = [
      ...withCategory,
      ...doctorRows,
      ...subscriptionTransactions,
      ...hiringFeeTransactions,
      ...onlineTestTransactions,
    ].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    const withGst = await attachGstBreakdown(combined as any[]);
    res.status(200).json(await attachTransactionDetails(withGst));
  } catch (err: any) {
    console.error("❌ Error fetching transactions:", err.message);
    res.status(500).json({ message: "Failed to fetch transactions", error: err.message });
  }
});

/** ✅ OWNER: Cancel one of the requester's own orders (user, clinic, or
 * B2B user — scoped by the same identity headers as GET /my, so one
 * account can never cancel another account's order). */
router.put("/:orderId/cancel", async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const userId = req.headers["x-user-id"] as string;
    const clinicId = req.headers["x-clinic-id"] as string;
    const b2bUserId = req.headers["x-b2buser-id"] as string;
    const ownerType = String(req.headers["x-owner-type"] || "").toLowerCase();

    if (!userId && !clinicId && !b2bUserId) {
      return res.status(401).json({ message: "User, clinic, or B2B user ID missing" });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    const isOwner =
      ownerType === "clinic" || clinicId
        ? clinicId && String(order.clinicId) === String(clinicId)
        : ownerType === "b2buser" || b2bUserId
        ? b2bUserId && String(order.b2bUserId) === String(b2bUserId)
        : userId && String(order.userId) === String(userId);

    if (!isOwner) {
      return res.status(403).json({ message: "You can only cancel your own orders" });
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({ message: "This order is already cancelled" });
    }
    if (order.status === "Delivered") {
      return res.status(400).json({ message: "A delivered order cannot be cancelled" });
    }
    if (order.status === "Shipped") {
      return res.status(400).json({
        message:
          "This order has already been shipped and can't be cancelled here. Please contact our support team.",
      });
    }

    // Cancel the courier shipment first — if Shiprocket refuses (e.g. it was
    // just picked up), keep the order active rather than cancel a parcel
    // that's already on its way.
    if ((order as any).shipment?.srOrderId) {
      try {
        await cancelShipmentForOrder(order);
      } catch (shipErr: any) {
        console.error("Shiprocket cancel failed:", shipErr?.message);
        return res.status(400).json({
          message:
            "This order is already with the courier and can't be cancelled here. Please contact our support team.",
        });
      }
    }

    // Patients can't self-cancel a treatment booking — it needs the clinic
    // in the loop, so they're directed to support instead (see the
    // matching note on the user's treatment order history page).
    if (order.ownerType === "user" && isTreatmentLike(order)) {
      return res.status(403).json({
        message:
          "Treatment bookings can't be cancelled here. Please contact our support team for cancellation or any other query.",
      });
    }

    order.status = "Cancelled";
    await order.save();

    // Cancellation emails — best-effort, never block the response. Mirrors
    // the booking-confirmation flow: the buyer always gets notified, and
    // the clinic (for any treatment line items that had one picked at
    // checkout) gets notified too.
    const cancelledAt = order.updatedAt || new Date();

    resolveOrderRecipient(order)
      .then((recipient) => {
        if (!recipient?.email) return;

        const { subject, text, html } = buildOrderCancellationEmail({
          recipientName: recipient.name || "",
          orderId: String(order._id),
          orderType: order.orderType,
          items: order.products.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            price: item.price,
            itemType: item.itemType,
            clinicName: item.clinicName,
            clinicAddress: item.clinicAddress,
          })),
          totalAmount: order.totalAmount,
          cancelledAt,
        });

        return sendMail(recipient.email, subject, text, html);
      })
      .catch((err) => console.error("Failed to send order cancellation email:", err));

    const treatmentClinicGroups = new Map<
      string,
      { clinicName?: string; items: typeof order.products }
    >();
    order.products.forEach((item) => {
      if (item.itemType === "treatment" && item.clinicId) {
        const group = treatmentClinicGroups.get(item.clinicId) || {
          clinicName: item.clinicName,
          items: [],
        };
        group.items.push(item);
        treatmentClinicGroups.set(item.clinicId, group);
      }
    });

    if (treatmentClinicGroups.size > 0) {
      resolveOrderRecipient(order)
        .then((buyer) => {
          treatmentClinicGroups.forEach((group, clinicId) => {
            Clinic.findById(clinicId)
              .select("clinicName email")
              .then((clinic) => {
                if (!clinic?.email) return;

                const { subject, text, html } = buildClinicTreatmentCancellationEmail({
                  clinicName: clinic.clinicName || group.clinicName || "",
                  orderId: String(order._id),
                  patientName: buyer?.name || "",
                  patientEmail: buyer?.email,
                  patientPhone: buyer?.phone,
                  items: group.items.map((item) => ({
                    name: item.name,
                    quantity: item.quantity,
                    price: item.price,
                  })),
                  cancelledAt,
                });

                return sendMail(clinic.email, subject, text, html);
              })
              .catch((err) =>
                console.error("Failed to send clinic treatment-cancellation email:", err)
              );
          });
        })
        .catch((err) =>
          console.error("Failed to resolve buyer info for clinic cancellation email:", err)
        );
    }

    res.status(200).json({ message: "Order cancelled", order });
  } catch (err: any) {
    console.error("❌ Error cancelling order:", err.message);
    res.status(500).json({ message: "Failed to cancel order", error: err.message });
  }
});

/** ✅ ADMIN: Update order status */
router.put("/:orderId/status", async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;

    const validStatuses = ["Pending", "Shipped", "Delivered", "Cancelled"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid order status" });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    // Cancelling an order from admin also cancels its courier shipment.
    let shipmentWarning: string | undefined;
    if (status === "Cancelled" && (order as any).shipment?.srOrderId) {
      try {
        await cancelShipmentForOrder(order);
      } catch (shipErr: any) {
        shipmentWarning = `Order cancelled, but the Shiprocket shipment could not be cancelled: ${
          shipErr?.message || "unknown error"
        }`;
      }
    }

    (order as any).status = status;
    await order.save();

    res.status(200).json({
      message: shipmentWarning || "Order status updated",
      order,
      ...(shipmentWarning ? { shipmentWarning } : {}),
    });
  } catch (err: any) {
    console.error("❌ Error updating order status:", err.message);
    res.status(500).json({ message: "Failed to update order status", error: err.message });
  }
});

/** ✅ CLINIC: Delete one of the clinic's own orders (including orders
 * inherited from a "Become a Clinic" B2B conversion) */
router.delete("/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const clinicId = req.headers["x-clinic-id"] as string;
    const ownerType = String(req.headers["x-owner-type"] || "").toLowerCase();

    if (ownerType !== "clinic" || !clinicId) {
      return res.status(403).json({ message: "Only a clinic can delete an order" });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (String(order.clinicId) !== String(clinicId)) {
      return res.status(403).json({ message: "You can only delete your own clinic orders" });
    }

    await Order.findByIdAndDelete(orderId);
    res.status(200).json({ message: "Order deleted successfully" });
  } catch (err: any) {
    console.error("❌ Error deleting order:", err.message);
    res.status(500).json({ message: "Failed to delete order", error: err.message });
  }
});

export default router;
