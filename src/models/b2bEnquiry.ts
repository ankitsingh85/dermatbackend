import mongoose, { Document, Schema } from "mongoose";

export const ENQUIRY_TYPES = ["bulkPurchase", "coursesTraining"] as const;
export const ENQUIRY_STATUSES = ["new", "in-progress", "closed"] as const;

export interface IB2BEnquiry extends Document {
  enquiryCode: string;
  type: (typeof ENQUIRY_TYPES)[number];
  name: string;
  phone: string;
  email?: string;
  clinicName?: string;
  city?: string;
  requirement: string;
  quantity?: string;
  requesterRole?: string;
  requesterId?: string;
  status: (typeof ENQUIRY_STATUSES)[number];
  adminNotes?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const B2BEnquirySchema = new Schema<IB2BEnquiry>(
  {
    enquiryCode: { type: String, unique: true, index: true },
    type: { type: String, enum: ENQUIRY_TYPES, required: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true, default: "" },
    clinicName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    requirement: { type: String, required: true, trim: true },
    quantity: { type: String, trim: true, default: "" },
    requesterRole: { type: String, trim: true, default: "" },
    requesterId: { type: String, trim: true, default: "" },
    status: { type: String, enum: ENQUIRY_STATUSES, default: "new" },
    adminNotes: { type: String, trim: true, default: "" },
  },
  { timestamps: true }
);

B2BEnquirySchema.pre("save", async function (next) {
  if (this.enquiryCode) return next();
  const now = new Date();
  const prefix = `ENQ-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const last = await mongoose
    .model("B2BEnquiry")
    .findOne({ enquiryCode: { $regex: `^${prefix}-` } })
    .sort({ createdAt: -1 })
    .select("enquiryCode");
  const lastNo = last?.enquiryCode ? Number(String(last.enquiryCode).split("-")[2]) : 0;
  this.enquiryCode = `${prefix}-${(Number.isFinite(lastNo) ? lastNo : 0) + 1}`;
  next();
});

export default mongoose.models.B2BEnquiry ||
  mongoose.model<IB2BEnquiry>("B2BEnquiry", B2BEnquirySchema);
