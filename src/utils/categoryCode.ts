import type { Model, Schema } from "mongoose";

/** Next readable code for a category collection, e.g. "B2BCat-202612-3":
 * prefix + year/month of creation + running number within that month
 * (same style as CourType-/TrngType- codes). */
export const nextCategoryCode = async (model: Model<any>, prefix: string, when = new Date()) => {
  const stem = `${prefix}-${when.getFullYear()}${String(when.getMonth() + 1).padStart(2, "0")}-`;
  const existing = await model
    .find({ code: { $regex: `^${stem}\\d+$` } })
    .select("code")
    .lean();
  const max = existing.reduce(
    (m: number, d: any) => Math.max(m, Number(String(d.code).split("-").pop()) || 0),
    0
  );
  return `${stem}${max + 1}`;
};

/** Adds a unique `code` field that is filled in automatically on create. */
export const addCategoryCode = (schema: Schema, prefix: string) => {
  schema.add({ code: { type: String, trim: true, unique: true, sparse: true } });
  schema.pre("validate", async function (this: any) {
    if (!this.code) {
      this.code = await nextCategoryCode(this.constructor as Model<any>, prefix);
    }
  });
};
