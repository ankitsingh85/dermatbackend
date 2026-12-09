import mongoose, { Schema, Document } from "mongoose";

export interface IReview extends Document {
  productId: string;

  name: string;

  rating: number;

  comment: string;

  // Verified buyer (clinic / B2B user / doctor) — absent on old open reviews.
  reviewerId?: string;
  reviewerType?: "clinic" | "b2buser" | "doctor";
  images?: string[];
}

const reviewSchema = new Schema<IReview>(
  {
    productId: {
      type: String,
      required: true,
    },

    name: {
      type: String,
      required: true,
    },

    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
    },

    comment: {
      type: String,
      required: true,
    },

    reviewerId: { type: String, index: true },
    reviewerType: { type: String, enum: ["clinic", "b2buser", "doctor"] },
    images: { type: [String], default: [] },
  },

  {
    timestamps: true,
  },
);

export default mongoose.model<IReview>("Review", reviewSchema);
