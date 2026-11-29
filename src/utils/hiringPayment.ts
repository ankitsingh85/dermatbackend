import mongoose from "mongoose";
import HiringRequest from "../models/hiringRequest";

/** The hiring-fee fields safe to send to a browser (no gateway order id). */
export const publicPayment = (payment: any) => ({
  status: (payment?.status || "none") as "none" | "requested" | "paid",
  amount: Number(payment?.amount) || 0,
  note: payment?.note || "",
  source: payment?.source,
  requestedAt: payment?.requestedAt,
  method: payment?.method,
  methodDetails: payment?.methodDetails,
  paidAt: payment?.paidAt,
  razorpayPaymentId: payment?.razorpayPaymentId,
});

/** Attaches `hiringRequest: { _id, requestNumber, requestType, payment }` to
 * each ticket that is linked to a hiring request (one query for all). */
export const attachHiringPayment = async <T extends { hiringRequestId?: unknown }>(
  tickets: T[]
): Promise<(T & { hiringRequest?: Record<string, unknown> })[]> => {
  const ids = Array.from(
    new Set(
      tickets
        .map((t) => (t.hiringRequestId ? String(t.hiringRequestId) : ""))
        .filter((id) => id && mongoose.isValidObjectId(id))
    )
  );
  if (ids.length === 0) return tickets;

  const requests = await HiringRequest.find({ _id: { $in: ids } })
    .select("requestNumber requestType payment")
    .lean();
  const byId = new Map(requests.map((r) => [String(r._id), r]));

  return tickets.map((t) => {
    const r = t.hiringRequestId ? byId.get(String(t.hiringRequestId)) : undefined;
    if (!r) return t;
    return {
      ...t,
      hiringRequest: {
        _id: String(r._id),
        requestNumber: r.requestNumber,
        requestType: r.requestType || "free",
        payment: publicPayment(r.payment),
      },
    };
  });
};
