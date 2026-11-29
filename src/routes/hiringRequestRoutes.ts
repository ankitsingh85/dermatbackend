import express, { Request, Response } from "express";
import mongoose from "mongoose";
import HiringRequest, { HiringRequestStatus } from "../models/hiringRequest";
import SupportTicket, { TicketPriority } from "../models/supportTicket";
import upload from "../middleware/uploads";
import { businessAuth, optionalBusinessAuth, BusinessAuthRequest } from "../middleware/authBusiness";
import { resolveRequesterProfile } from "../utils/resolveRequesterProfile";
import { getHiringSettings } from "../models/hiringSettings";
import { adminAuth } from "../middleware/authAdmin";
import { publicPayment, attachHiringPayment } from "../utils/hiringPayment";
import {
  getRazorpay,
  isValidRazorpaySignature,
  describePaymentMethod,
} from "../utils/razorpayClient";

const router = express.Router();

const cleanText = (value: unknown) => String(value ?? "").trim();

const ALLOWED_STATUSES: HiringRequestStatus[] = ["pending", "in_review", "fulfilled", "cancelled"];
const ALLOWED_PRIORITIES: TicketPriority[] = ["low", "medium", "high"];

const REQUEST_PREFIX = "HR";

const generateRequestNumber = async () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `${REQUEST_PREFIX}-${year}${month}-`;

  const last = await HiringRequest.findOne({
    requestNumber: { $regex: `^${prefix}\\d+$` },
  }).sort({ createdAt: -1 });

  const lastSeq = Number(last?.requestNumber?.split("-").pop());
  const nextSeq = Number.isFinite(lastSeq) ? lastSeq + 1 : 1;
  return `${prefix}${nextSeq}`;
};

const TICKET_PREFIX = "TCK";

const generateTicketNumber = async () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `${TICKET_PREFIX}-${year}${month}-`;

  const last = await SupportTicket.findOne({
    ticketNumber: { $regex: `^${prefix}\\d+$` },
  }).sort({ createdAt: -1 });

  const lastSeq = Number(last?.ticketNumber?.split("-").pop());
  const nextSeq = Number.isFinite(lastSeq) ? lastSeq + 1 : 1;
  return `${prefix}${nextSeq}`;
};

/** Public: current hiring fee settings (shown on the request summary). */
router.get("/settings", async (_req: Request, res: Response) => {
  try {
    const settings = await getHiringSettings();
    return res.json({
      hiringFee: settings.hiringFee,
      allowFreeRequest: settings.allowFreeRequest,
    });
  } catch (err: any) {
    console.error("Fetch hiring settings error:", err);
    return res.status(500).json({ message: "Failed to load hiring settings", error: err.message });
  }
});

/** ✅ ADMIN: change the hiring fee / whether free requests are allowed. */
router.put("/settings", adminAuth, async (req: Request, res: Response) => {
  try {
    const settings = await getHiringSettings();
    if (req.body?.hiringFee !== undefined) {
      const fee = Number(req.body.hiringFee);
      if (!Number.isFinite(fee) || fee < 0) {
        return res.status(400).json({ message: "Hiring fee must be 0 or more" });
      }
      settings.hiringFee = Math.round(fee * 100) / 100;
    }
    if (typeof req.body?.allowFreeRequest === "boolean") {
      settings.allowFreeRequest = req.body.allowFreeRequest;
    }
    await settings.save();
    return res.json({
      message: "Hiring settings saved",
      hiringFee: settings.hiringFee,
      allowFreeRequest: settings.allowFreeRequest,
    });
  } catch (err: any) {
    console.error("Save hiring settings error:", err);
    return res.status(500).json({ message: "Failed to save hiring settings", error: err.message });
  }
});

/** Adds a system line to the chat of this hiring request — the ticket given,
 * else its newest non-closed ticket. Returns the updated ticket (or null). */
const postPaymentMessage = async (
  hiringRequestId: string,
  ticketId: unknown,
  entry: {
    kind: "payment_request" | "payment_cancelled" | "payment_received";
    senderType: "admin" | "requester";
    senderName: string;
    message: string;
    amount?: number;
  },
  nextStatus?: "open" | "answered"
) => {
  let ticket =
    typeof ticketId === "string" && mongoose.isValidObjectId(ticketId)
      ? await SupportTicket.findOne({ _id: ticketId, hiringRequestId })
      : null;
  if (!ticket) {
    ticket = await SupportTicket.findOne({ hiringRequestId, status: { $ne: "closed" } }).sort({
      createdAt: -1,
    });
  }
  if (!ticket) return null;
  ticket.messages.push({ ...entry, attachments: [] });
  if (nextStatus) ticket.status = nextStatus;
  await ticket.save();
  const [withFee] = await attachHiringPayment([ticket.toObject()]);
  return withFee;
};

/** ✅ ADMIN: ask the requester to pay a hiring fee (e.g. on a free request).
 * Also posts a payment card into the chat so the clinic can pay from there. */
router.post("/:id/payment/request", adminAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }
    const amount = Math.round(Number(req.body?.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount < 1) {
      return res.status(400).json({ message: "Enter an amount of at least ₹1" });
    }

    const request = await HiringRequest.findById(id);
    if (!request) return res.status(404).json({ message: "Hiring request not found" });
    if (request.payment?.status === "paid") {
      return res.status(400).json({ message: "This request has already been paid" });
    }

    const note = cleanText(req.body?.note);
    request.payment = {
      status: "requested",
      amount,
      note,
      source: "admin",
      requestedAt: new Date(),
    };
    await request.save();

    const ticket = await postPaymentMessage(
      id,
      req.body?.ticketId,
      {
        kind: "payment_request",
        senderType: "admin",
        senderName: "Support Team",
        message: note || `Please pay the hiring fee of ₹${amount} to continue with this request.`,
        amount,
      },
      "answered"
    );

    return res.json({
      message: "Payment requested",
      payment: publicPayment(request.payment),
      ticket,
    });
  } catch (err: any) {
    console.error("Request hiring fee error:", err);
    return res.status(500).json({ message: "Failed to request payment", error: err.message });
  }
});

/** ✅ ADMIN: withdraw a pending fee request (makes the request free again). */
router.post("/:id/payment/cancel", adminAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }
    const request = await HiringRequest.findById(id);
    if (!request) return res.status(404).json({ message: "Hiring request not found" });
    if (request.payment?.status !== "requested") {
      return res.status(400).json({ message: "There is no pending payment to withdraw" });
    }

    const amount = request.payment.amount;
    request.payment = { status: "none", amount: 0 };
    await request.save();

    const ticket = await postPaymentMessage(id, req.body?.ticketId, {
      kind: "payment_cancelled",
      senderType: "admin",
      senderName: "Support Team",
      message: `The payment request of ₹${amount} has been withdrawn. No payment is needed.`,
      amount,
    });

    return res.json({
      message: "Payment request withdrawn",
      payment: publicPayment(request.payment),
      ticket,
    });
  } catch (err: any) {
    console.error("Cancel hiring fee error:", err);
    return res.status(500).json({ message: "Failed to withdraw payment", error: err.message });
  }
});

/** ✅ BUSINESS: start checkout for the fee that is due. The amount always
 * comes from the server, never from the browser. */
router.post("/:id/payment/order", businessAuth, async (req: BusinessAuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }
    const request = await HiringRequest.findById(id);
    if (!request) return res.status(404).json({ message: "Hiring request not found" });
    if (String(request.requesterId) !== String(req.business?.id)) {
      return res.status(403).json({ message: "You cannot pay for this request" });
    }
    if (request.payment?.status === "paid") {
      return res.status(400).json({ message: "This request is already paid" });
    }
    if (request.payment?.status !== "requested" || !(request.payment.amount > 0)) {
      return res.status(400).json({ message: "No payment is due for this request" });
    }

    const order = await getRazorpay().orders.create({
      amount: Math.round(request.payment.amount * 100),
      currency: "INR",
      receipt: `hire_${Date.now()}`,
      notes: { hiringRequestId: String(request._id), requestNumber: request.requestNumber },
    });

    request.payment.razorpayOrderId = order.id;
    request.markModified("payment");
    await request.save();

    return res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      prefill: {
        name: request.requesterName,
        email: request.requesterEmail,
        contact: request.requesterPhone,
      },
      description: `Hiring fee — ${request.requestNumber}`,
    });
  } catch (err: any) {
    console.error("Create hiring fee order error:", err);
    return res.status(500).json({
      message: "Failed to start payment",
      error: err?.message || err?.error?.description,
    });
  }
});

/** ✅ BUSINESS: confirm the Razorpay payment and mark the fee as paid. */
router.post("/:id/payment/verify", businessAuth, async (req: BusinessAuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: "Missing payment details" });
    }

    const request = await HiringRequest.findById(id);
    if (!request) return res.status(404).json({ message: "Hiring request not found" });
    if (String(request.requesterId) !== String(req.business?.id)) {
      return res.status(403).json({ message: "You cannot pay for this request" });
    }
    if (request.payment?.status === "paid") {
      return res.json({ message: "Already paid", payment: publicPayment(request.payment) });
    }
    if (request.payment?.razorpayOrderId !== razorpay_order_id) {
      return res.status(400).json({ message: "This payment does not match the request" });
    }
    if (!isValidRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
      return res.status(400).json({ message: "Payment verification failed" });
    }

    let method: string | undefined;
    let methodDetails: string | undefined;
    try {
      const rp = await getRazorpay().payments.fetch(razorpay_payment_id);
      method = rp?.method;
      methodDetails = describePaymentMethod(rp);
    } catch (fetchErr: any) {
      console.error("⚠️ Could not fetch hiring fee payment details:", fetchErr?.message);
    }

    request.payment.status = "paid";
    request.payment.razorpayPaymentId = razorpay_payment_id;
    request.payment.method = method;
    request.payment.methodDetails = methodDetails;
    request.payment.paidAt = new Date();
    request.requestType = "paid";
    request.markModified("payment");
    await request.save();

    const paidLine = methodDetails ? ` via ${methodDetails}` : "";
    const ticket = await postPaymentMessage(id, req.body?.ticketId, {
      kind: "payment_received",
      senderType: "requester",
      senderName: request.requesterName,
      message: `Paid the hiring fee of ₹${request.payment.amount}${paidLine}.`,
      amount: request.payment.amount,
    });

    return res.json({ message: "Payment successful", payment: publicPayment(request.payment), ticket });
  } catch (err: any) {
    console.error("Verify hiring fee error:", err);
    return res.status(500).json({ message: "Failed to verify payment", error: err.message });
  }
});

/** Opens the admin chat (support ticket) for a new hiring request, so it
 * shows up in admin's Hiring & Support Tickets list straight away. */
export const openHiringRequestTicket = async (request: any) => {
  const d = request.hiringDetails || {};
  const members = Number(d.teamMembersRequired) || 1;
  const lines = [
    `New hiring request for ${members} × ${d.roleRequired}${d.location ? ` in ${d.location}` : ""}.`,
    d.jobType ? `Job type: ${d.jobType}` : "",
    d.experienceRequired ? `Experience: ${d.experienceRequired}` : "",
    d.salaryRange ? `Salary: ${d.salaryRange}` : "",
    d.requiredSkills ? `Skills: ${d.requiredSkills}` : "",
    d.additionalInfo ? `Notes: ${d.additionalInfo}` : "",
  ].filter(Boolean);

  return SupportTicket.create({
    ticketNumber: await generateTicketNumber(),
    requesterType: request.requesterType,
    requesterId: request.requesterId,
    requesterName: request.requesterName,
    requesterEmail: request.requesterEmail,
    requesterPhone: request.requesterPhone,
    department: "Hiring",
    subject: `Hiring request: ${d.roleRequired}`,
    priority: "medium",
    status: "open",
    hiringDetails: d,
    hiringRequestId: request._id,
    messages: [
      {
        senderType: "requester",
        senderName: request.requesterName,
        message: lines.join("\n"),
        attachments: [],
      },
    ],
  });
};

/** ✅ BUSINESS: send a new hiring request — no ticket/conversation yet,
 * just the structured job requirement. Status starts as "pending"
 * (shown to the requester as "Request Sent"). */
router.post("/", businessAuth, async (req: BusinessAuthRequest, res: Response) => {
  try {
    const requesterType = req.business?.role;
    const requesterId = req.business?.id;
    if (!requesterType || !requesterId || !mongoose.isValidObjectId(requesterId)) {
      return res.status(401).json({ message: "Invalid business session" });
    }

    const profile = await resolveRequesterProfile(requesterType, requesterId);
    if (!profile) {
      return res.status(404).json({ message: "Requester account not found" });
    }

    const roleRequired = cleanText(req.body?.roleRequired);
    const location = cleanText(req.body?.location);
    if (!roleRequired || !location) {
      return res.status(400).json({ message: "Role and location are required" });
    }

    const teamMembersRequired = Number(req.body?.teamMembersRequired) || 1;

    // Fee choice: with a fee configured, the requester either pays it
    // ("paid" — amount becomes due right away and checkout opens) or sends
    // a free request (if admin allows that). No fee configured = free.
    const settings = await getHiringSettings();
    const fee = Math.max(0, Number(settings.hiringFee) || 0);
    const wantsPaid = req.body?.paymentChoice === "paid";
    if (fee > 0 && !wantsPaid && !settings.allowFreeRequest) {
      return res.status(400).json({ message: "A hiring fee of ₹" + fee + " is required to send a request" });
    }
    const requestType: "paid" | "free" = fee > 0 && wantsPaid ? "paid" : "free";
    const payment =
      requestType === "paid"
        ? { status: "requested" as const, amount: fee, source: "checkout" as const, requestedAt: new Date() }
        : { status: "none" as const, amount: 0 };

    const requestNumber = await generateRequestNumber();

    const request = await HiringRequest.create({
      requestNumber,
      requesterType,
      requesterId,
      requesterName: profile.name,
      requesterEmail: profile.email,
      requesterPhone: profile.phone,
      status: "pending",
      hiringDetails: {
        roleRequired,
        jobType: cleanText(req.body?.jobType),
        teamMembersRequired,
        experienceRequired: cleanText(req.body?.experienceRequired),
        location,
        salaryRange: cleanText(req.body?.salaryRange),
        requiredSkills: cleanText(req.body?.requiredSkills),
        additionalInfo: cleanText(req.body?.additionalInfo),
      },
      requestType,
      payment,
    });

    // Best-effort: the request itself is already saved; a failure here only
    // means admin sees it once the clinic raises a query.
    try {
      await openHiringRequestTicket(request);
    } catch (ticketErr: any) {
      console.error("⚠️ Could not open chat for hiring request:", ticketErr?.message);
    }

    return res.status(201).json({ message: "Request sent", request });
  } catch (err: any) {
    console.error("Create hiring request error:", err);
    return res.status(500).json({ message: "Failed to send request", error: err.message });
  }
});

/** ✅ BUSINESS: list the logged-in requester's own hiring requests. */
router.get("/mine", businessAuth, async (req: BusinessAuthRequest, res: Response) => {
  try {
    const requesterId = req.business?.id;
    const requesterType = req.business?.role;
    if (!requesterId || !requesterType) {
      return res.status(401).json({ message: "Invalid business session" });
    }

    const query: Record<string, unknown> = { requesterType, requesterId };
    if (typeof req.query.status === "string" && ALLOWED_STATUSES.includes(req.query.status as HiringRequestStatus)) {
      query.status = req.query.status;
    }

    const requests = await HiringRequest.find(query).sort({ createdAt: -1 }).lean();
    return res.json(requests);
  } catch (err: any) {
    console.error("Fetch my hiring requests error:", err);
    return res.status(500).json({ message: "Failed to fetch requests", error: err.message });
  }
});

/** ✅ ADMIN: list every hiring request, newest first. */
router.get("/", async (req: Request, res: Response) => {
  try {
    const query: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && ALLOWED_STATUSES.includes(req.query.status as HiringRequestStatus)) {
      query.status = req.query.status;
    }
    if (typeof req.query.requesterType === "string") {
      query.requesterType = req.query.requesterType;
    }

    const requests = await HiringRequest.find(query).sort({ createdAt: -1 }).lean();
    return res.json(requests);
  } catch (err: any) {
    console.error("Fetch all hiring requests error:", err);
    return res.status(500).json({ message: "Failed to fetch requests", error: err.message });
  }
});

/** Hiring request detail — business owner (auth'd) or admin (unauthenticated). */
router.get("/:id", optionalBusinessAuth, async (req: BusinessAuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }

    const request = await HiringRequest.findById(id).lean();
    if (!request) {
      return res.status(404).json({ message: "Hiring request not found" });
    }

    if (req.business && String(request.requesterId) !== String(req.business.id)) {
      return res.status(403).json({ message: "You cannot view this request" });
    }

    return res.json(request);
  } catch (err: any) {
    console.error("Fetch hiring request error:", err);
    return res.status(500).json({ message: "Failed to fetch request", error: err.message });
  }
});

/** ✅ ADMIN: update a hiring request's status (pending/in_review/fulfilled/cancelled). */
router.patch("/:id/status", async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const status = cleanText(req.body?.status) as HiringRequestStatus;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid request id" });
    }
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const request = await HiringRequest.findByIdAndUpdate(id, { status }, { new: true });
    if (!request) {
      return res.status(404).json({ message: "Hiring request not found" });
    }

    return res.json({ message: "Status updated", request });
  } catch (err: any) {
    console.error("Update hiring request status error:", err);
    return res.status(500).json({ message: "Failed to update status", error: err.message });
  }
});

/** ✅ BUSINESS: raise a ticket (a query/conversation) against this hiring
 * request. Only one active (non-closed) ticket is allowed per request at
 * a time — once it's closed, a new one can be raised the same way. */
router.post(
  "/:id/tickets",
  businessAuth,
  upload.array("attachments", 5),
  async (req: BusinessAuthRequest, res: Response) => {
    try {
      const { id } = req.params;
      if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ message: "Invalid request id" });
      }

      const requesterType = req.business?.role;
      const requesterId = req.business?.id;
      if (!requesterType || !requesterId) {
        return res.status(401).json({ message: "Invalid business session" });
      }

      const request = await HiringRequest.findById(id);
      if (!request) {
        return res.status(404).json({ message: "Hiring request not found" });
      }
      if (String(request.requesterId) !== String(requesterId)) {
        return res.status(403).json({ message: "You cannot raise a ticket on this request" });
      }

      const activeTicket = await SupportTicket.exists({
        hiringRequestId: id,
        status: { $ne: "closed" },
      });
      if (activeTicket) {
        return res.status(400).json({ message: "You already have an open ticket for this request" });
      }

      const message = cleanText(req.body?.message);
      if (!message) {
        return res.status(400).json({ message: "Please describe your query" });
      }

      const priority = ALLOWED_PRIORITIES.includes(req.body?.priority)
        ? (req.body.priority as TicketPriority)
        : "medium";

      const files = req.files as Express.Multer.File[] | undefined;
      const attachments = (files || []).map((file) => ({
        url: `/uploads/${file.filename}`,
        name: file.originalname,
      }));

      const ticketNumber = await generateTicketNumber();

      const ticket = await SupportTicket.create({
        ticketNumber,
        requesterType,
        requesterId,
        requesterName: request.requesterName,
        requesterEmail: request.requesterEmail,
        requesterPhone: request.requesterPhone,
        department: "Hiring",
        subject: cleanText(req.body?.subject) || `Query on ${request.hiringDetails.roleRequired}`,
        priority,
        status: "open",
        hiringDetails: request.hiringDetails,
        hiringRequestId: request._id,
        messages: [
          {
            senderType: "requester",
            senderName: request.requesterName,
            message,
            attachments,
          },
        ],
      });

      return res.status(201).json({ message: "Ticket raised", ticket });
    } catch (err: any) {
      console.error("Raise ticket on hiring request error:", err);
      return res.status(500).json({ message: "Failed to raise ticket", error: err.message });
    }
  }
);

export default router;
