import mongoose, { Document, Schema } from "mongoose";
import { IOrderShipment, OrderShipmentSchema } from "./order";

export interface IDoctorOrder extends Document {
  doctorId: mongoose.Types.ObjectId;
  ownerType: "doctor";
  orderType: "product" | "treatment";
  products: {
    id: string;
    name: string;
    quantity: number;
    price: number;
    image?: string;
    itemType?: "product" | "treatment";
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
  buyerGstNumber?: string;
  address: {
    type: string;
    address: string;
  };
  paymentStatus?: "pending" | "success" | "failed";
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  status?: "Pending" | "Shipped" | "Delivered" | "Cancelled";
  // Courier shipment (Shiprocket) for physical product orders.
  shipment?: IOrderShipment;
  createdAt?: Date;
  updatedAt?: Date;
}

const DoctorOrderSchema = new Schema<IDoctorOrder>(
  {
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: "Doctor",
      required: true,
      index: true,
    },
    ownerType: {
      type: String,
      enum: ["doctor"],
      default: "doctor",
      required: true,
    },
    orderType: {
      type: String,
      enum: ["product", "treatment"],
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
        itemType: { type: String, enum: ["product", "treatment"], default: "product" },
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
        enum: ["Home", "Work", "Other", "Doctor"],
        required: true,
      },
      address: { type: String, required: true },
    },
    paymentStatus: {
      type: String,
      enum: ["pending", "success", "failed"],
      default: "success",
    },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },
    status: {
      type: String,
      enum: ["Pending", "Shipped", "Delivered", "Cancelled"],
      default: "Pending",
    },
    shipment: { type: OrderShipmentSchema, required: false },
  },
  { timestamps: true }
);

const DoctorOrder = mongoose.model<IDoctorOrder>("DoctorOrder", DoctorOrderSchema);
export default DoctorOrder;
