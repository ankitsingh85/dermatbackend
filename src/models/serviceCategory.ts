import mongoose, { Document, Schema } from "mongoose";
import { addCategoryCode } from "../utils/categoryCode";

export interface IServiceCategory extends Document {
  name: string;
  imageUrl: string; // Base64 string
  // Readable ID, e.g. SerCat-202608-1 (auto-generated).
  code?: string;
}

const ServiceCategorySchema: Schema = new Schema<IServiceCategory>(
  {
    name: {
      type: String,
      required: [true, "Service category name is required"],
      trim: true,
    },
    imageUrl: {
      type: String,
      required: [true, "Service category image is required"],
    },
  },
  { timestamps: true }
);

addCategoryCode(ServiceCategorySchema, "SerCat");

export default mongoose.model<IServiceCategory>(
  "ServiceCategory",
  ServiceCategorySchema
);
