import mongoose, { Schema, model, models, HydratedDocument } from "mongoose";
import { addCategoryCode } from "../utils/categoryCode";

/* ================= INTERFACE ================= */
export interface IB2BCategory {
  _id?: string;
  name: string;
  imageUrl: string;
  // Readable ID, e.g. B2BCat-202608-1 (auto-generated).
  code?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type B2BCategoryDocument = HydratedDocument<IB2BCategory>;

/* ================= SCHEMA ================= */
const B2BCategorySchema = new Schema<B2BCategoryDocument>(
  {
    name: { type: String, required: true, unique: true },
    imageUrl: { type: String, required: true },
  },
  { timestamps: true }
);

addCategoryCode(B2BCategorySchema, "B2BCat");

/* ================= MODEL ================= */
const B2BCategoryModel =
  (models.B2BCategory as mongoose.Model<B2BCategoryDocument>) ||
  model<B2BCategoryDocument>("B2BCategory", B2BCategorySchema);

export default B2BCategoryModel;
