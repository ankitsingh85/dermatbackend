import mongoose, { Document, Schema } from "mongoose";

/** Single-document settings for the hiring portal, edited by admin. */
export interface IHiringSettings extends Document {
  hiringFee: number;
  allowFreeRequest: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

const HiringSettingsSchema = new Schema<IHiringSettings>(
  {
    hiringFee: { type: Number, default: 0, min: 0 },
    allowFreeRequest: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const HiringSettings =
  (mongoose.models.HiringSettings as mongoose.Model<IHiringSettings>) ||
  mongoose.model<IHiringSettings>("HiringSettings", HiringSettingsSchema);

export const getHiringSettings = async () => {
  const existing = await HiringSettings.findOne();
  if (existing) return existing;
  return HiringSettings.create({});
};

export default HiringSettings;
