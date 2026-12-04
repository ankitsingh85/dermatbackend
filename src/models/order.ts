import mongoose, { Document, Schema } from "mongoose";

export interface IShipmentEvent {
  status?: string;
  activity?: string;
  location?: string;
  date?: Date;
}

/** Courier shipment created for a product order (currently Shiprocket). */
export interface IOrderShipment {
  provider: "shiprocket";
  channelOrderId?: string; // the order_id we sent to Shiprocket
  srOrderId?: number; // Shiprocket's own order id
  shipmentId?: number;
  awbCode?: string;
  courierId?: number;
  courierName?: string;
  status?: string; // latest raw courier status, e.g. "IN TRANSIT"
  labelUrl?: string;
  invoiceUrl?: string;
  trackingUrl?: string;
  pickupScheduledDate?: string;
  pickupTokenNumber?: string;
  etd?: string;
  weightKg?: number;
  lengthCm?: number;
  breadthCm?: number;
  heightCm?: number;
  attempts?: number;
  error?: string; // last error from Shiprocket, shown to admin
  createdAt?: Date;
  deliveredAt?: Date;
  lastSyncedAt?: Date;
  history?: IShipmentEvent[];
}

export interface IOrder extends Document {
  userId?: mongoose.Types.ObjectId;
  clinicId?: mongoose.Types.ObjectId;
  b2bUserId?: mongoose.Types.ObjectId;
  ownerType?: "user" | "clinic" | "b2buser";
  orderType: "product" | "treatment" | "consultation";
  products: {
    id: string;
    name: string;
    quantity: number;
    price: number;
    image?: string;
    itemType?: "product" | "treatment" | "consultation";
    // Only meaningful for treatment items — the clinic the user picked
    // (via the clinic-selection modal at checkout) to visit for that
    // treatment. Denormalized at order time, same as the rest of the
    // product line, so the order stays an accurate record even if the
    // clinic's details change later.
    clinicId?: string;
    clinicName?: string;
    clinicAddress?: string;
    gstPercent?: number;
    hsnCode?: string;
    categories?: { id?: string | null; name: string }[];
    categoryKind?: string;
    itemCode?: string;
    mrp?: number;
  }[];
  totalAmount: number;
  couponCode?: string;
  discountAmount?: number;
  // Optional GSTIN the buyer entered at checkout (for a GST invoice).
  buyerGstNumber?: string;
  address: {
    type: string;
    address: string;
    // Structured parts of the delivery address — needed by the courier
    // (Shiprocket). Optional because older orders only have the text line.
    fullName?: string;
    phone?: string;
    line1?: string;
    city?: string;
    state?: string;
    pincode?: string;
  };
  shipment?: IOrderShipment;
  paymentStatus?: "pending" | "success" | "failed";
  status?: "Pending" | "Shipped" | "Delivered" | "Cancelled";
  // Set once the clinic has OTP-verified the patient in person and begun
  // the treatment (see the "Start Treatment" flow in orderRoutes.ts).
  treatmentStartedAt?: Date;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  // Captured from Razorpay at verification time (payments.fetch) — the raw
  // method ("card" | "upi" | "netbanking" | "wallet" | "emi" | ...) plus a
  // human-readable summary ("UPI — name@bank", "Card — Visa ••1234", ...)
  // for admin reporting, since Razorpay itself is the only source of this.
  paymentMethod?: string;
  paymentMethodDetails?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const OrderSchema = new Schema<IOrder>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: false,
    },
    clinicId: {
      type: Schema.Types.ObjectId,
      ref: "Clinic",
      required: false,
      index: true,
    },
    b2bUserId: {
      type: Schema.Types.ObjectId,
      ref: "B2BUser",
      required: false,
      index: true,
    },
    ownerType: {
      type: String,
      enum: ["user", "clinic", "b2buser"],
      default: "user",
    },
    orderType: {
      type: String,
      enum: ["product", "treatment", "consultation"],
      default: "product",
      index: true,
    },
    products: [
      {
        id: { type: String, required: true },
        name: { type: String, required: true },
        quantity: { type: Number, required: true },
        price: { type: Number, required: true },
        image: { type: String },
        itemType: {
          type: String,
          enum: ["product", "treatment", "consultation"],
          default: "product",
        },
        clinicId: { type: String },
        clinicName: { type: String },
        clinicAddress: { type: String },
        // Snapshotted at purchase so later product edits/deletes don't change it.
        gstPercent: { type: Number, min: 0, max: 100 },
        hsnCode: { type: String },
        categories: [{ _id: false, id: { type: String }, name: { type: String } }],
        categoryKind: { type: String },
        itemCode: { type: String },
        mrp: { type: Number, min: 0 },
      },
    ],
    totalAmount: {
      type: Number,
      required: true,
    },
    couponCode: { type: String, trim: true, uppercase: true },
    discountAmount: { type: Number, min: 0 },
    buyerGstNumber: { type: String, trim: true, uppercase: true },
    address: {
      type: {
        type: String,
        enum: ["Home", "Work", "Other", "Clinic", "Doctor", "Business"],
        required: true,
      },
      address: { type: String, required: true },
      fullName: { type: String, trim: true },
      phone: { type: String, trim: true },
      line1: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      pincode: { type: String, trim: true },
    },
    shipment: {
      type: new Schema<IOrderShipment>(
        {
          provider: { type: String, enum: ["shiprocket"], default: "shiprocket" },
          channelOrderId: String,
          srOrderId: Number,
          shipmentId: Number,
          awbCode: String,
          courierId: Number,
          courierName: String,
          status: String,
          labelUrl: String,
          invoiceUrl: String,
          trackingUrl: String,
          pickupScheduledDate: String,
          pickupTokenNumber: String,
          etd: String,
          weightKg: Number,
          lengthCm: Number,
          breadthCm: Number,
          heightCm: Number,
          attempts: { type: Number, default: 0 },
          error: String,
          createdAt: Date,
          deliveredAt: Date,
          lastSyncedAt: Date,
          history: [
            {
              _id: false,
              status: String,
              activity: String,
              location: String,
              date: Date,
            },
          ],
        },
        { _id: false }
      ),
      required: false,
    },
    paymentStatus: {
      type: String,
      enum: ["pending", "success", "failed"],
      default: "success",
    },
    status: {
      type: String,
      enum: ["Pending", "Shipped", "Delivered", "Cancelled"],
      default: "Pending",
    },
    treatmentStartedAt: { type: Date },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },
    paymentMethod: { type: String },
    paymentMethodDetails: { type: String },
  },
  { timestamps: true }
);

const Order = mongoose.model<IOrder>("Order", OrderSchema);
export default Order;
