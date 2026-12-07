import mongoose, { Document, Schema } from "mongoose";

// The B2B home page shows exactly three offer tiles, one per slot.
export const B2B_OFFER_SLOTS = ["bulkPurchase", "coursesTraining", "hiringStaff"] as const;
export type B2BOfferSlot = (typeof B2B_OFFER_SLOTS)[number];

export const B2B_OFFER_SLOT_LABELS: Record<B2BOfferSlot, string> = {
  bulkPurchase: "Bulk Purchase",
  coursesTraining: "Courses & Training",
  hiringStaff: "Hiring Staff",
};

export interface IB2BOffer extends Document {
  slot: B2BOfferSlot;
  imageUrl: string;
  title?: string;
  isActive: boolean;
}

const B2BOfferSchema = new Schema<IB2BOffer>(
  {
    slot: { type: String, enum: B2B_OFFER_SLOTS, required: true, unique: true },
    imageUrl: { type: String, default: "", trim: true },
    title: { type: String, default: "", trim: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.models.B2BOffer ||
  mongoose.model<IB2BOffer>("B2BOffer", B2BOfferSchema);
