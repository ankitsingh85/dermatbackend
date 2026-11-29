import Razorpay from "razorpay";
import crypto from "crypto";

let client: Razorpay | null = null;

/** Lazily-built Razorpay client so env vars are read after dotenv loads. */
export const getRazorpay = () => {
  if (!client) {
    client = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID as string,
      key_secret: process.env.RAZORPAY_KEY_SECRET as string,
    });
  }
  return client;
};

export const isValidRazorpaySignature = (
  orderId: string,
  paymentId: string,
  signature: string
) => {
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET as string)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Razorpay's payments.fetch() returns method-specific sub-objects only for
// the method actually used — this turns that into one readable line for
// admin reporting, since nothing downstream can call Razorpay itself.
export const describePaymentMethod = (payment: any): string => {
  const method = String(payment?.method || "").toLowerCase();
  switch (method) {
    case "upi":
      return payment?.vpa ? `UPI — ${payment.vpa}` : "UPI";
    case "card": {
      const card = payment?.card || {};
      const network = card.network || "Card";
      const last4 = card.last4 ? ` ••${card.last4}` : "";
      const type = card.type ? ` (${card.type})` : "";
      return `${network}${last4}${type}`;
    }
    case "netbanking":
      return payment?.bank ? `Netbanking — ${payment.bank}` : "Netbanking";
    case "wallet":
      return payment?.wallet ? `Wallet — ${payment.wallet}` : "Wallet";
    case "emi":
      return "EMI";
    default:
      return method ? method.charAt(0).toUpperCase() + method.slice(1) : "Unknown";
  }
};
