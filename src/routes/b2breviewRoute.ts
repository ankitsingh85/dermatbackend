import express from "express";
import fs from "fs";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import Review from "../models/b2breview";
import B2BProduct from "../models/B2BProduct";
import Order from "../models/order";
import DoctorOrder from "../models/doctorOrder";
import Clinic from "../models/clinic";
import B2BUser from "../models/B2BUser";
import Doctor from "../models/doctor";
import upload from "../middleware/uploads";

const router = express.Router();

/* Only a verified purchaser can review a B2B product — a clinic, B2B user
   or doctor who has a paid, non-cancelled order containing it — and only
   once. Identity comes from the verified JWT, never the request body. */

type Reviewer = { id: string; type: "clinic" | "b2buser" | "doctor" };

const readReviewer = (req: express.Request): Reviewer | null => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.split(" ")[1], process.env.JWT_SECRET || "secret") as {
      id?: string;
      role?: string;
    };
    const role = String(decoded?.role || "").toLowerCase();
    if (!decoded?.id || !["clinic", "b2buser", "doctor"].includes(role)) return null;
    return { id: String(decoded.id), type: role as Reviewer["type"] };
  } catch {
    return null;
  }
};

const removeFiles = async (files?: Express.Multer.File[]) => {
  await Promise.all((files || []).map((f) => fs.promises.unlink(f.path).catch(() => undefined)));
};

const hasPurchased = async (who: Reviewer, productId: string) => {
  // Only delivered orders can be reviewed.
  const base = { paymentStatus: "success", status: "Delivered", "products.id": productId };
  if (who.type === "doctor") {
    return Boolean(await DoctorOrder.exists({ ...base, doctorId: who.id }));
  }
  return Boolean(
    await Order.exists({
      ...base,
      ...(who.type === "clinic" ? { clinicId: who.id } : { b2bUserId: who.id }),
    })
  );
};

const reviewerName = async (who: Reviewer) => {
  if (who.type === "clinic") {
    const c: any = await Clinic.findById(who.id).select("clinicName").lean();
    return c?.clinicName || "";
  }
  if (who.type === "b2buser") {
    const b: any = await B2BUser.findById(who.id).select("name").lean();
    return b?.name || "";
  }
  const d: any = await Doctor.findById(who.id).select("title firstName lastName").lean();
  return d ? `${d.title || "Dr."} ${d.firstName || ""} ${d.lastName || ""}`.replace(/\s+/g, " ").trim() : "";
};

/* Which products has the logged-in business user already reviewed? */
router.get("/mine/ids", async (req, res) => {
  try {
    const who = readReviewer(req);
    if (!who) return res.status(401).json({ message: "Please log in" });
    const rows = await Review.find({ reviewerId: who.id }).select("productId").lean();
    res.json({ productIds: rows.map((r: any) => String(r.productId)) });
  } catch {
    res.status(500).json({ message: "Failed to load your reviews" });
  }
});

/* ADD REVIEW (purchase-verified, optional photos) */
router.post("/", upload.array("images", 5), async (req, res) => {
  const all = (req.files as Express.Multer.File[]) || [];
  const images = all.filter((f) => String(f.mimetype || "").startsWith("image/"));
  const discard = () => removeFiles(all);
  try {
    const who = readReviewer(req);
    if (!who) {
      await discard();
      return res.status(401).json({ message: "Please log in to write a review" });
    }

    const productId = String(req.body.productId || "");
    const rating = Number(req.body.rating);
    const comment = String(req.body.comment ?? "").trim();
    if (!mongoose.isValidObjectId(productId)) {
      await discard();
      return res.status(400).json({ message: "Reviews can only be written for products" });
    }
    if (!Number.isFinite(rating) || rating < 1 || rating > 5 || !comment) {
      await discard();
      return res.status(400).json({ message: "Rating (1-5) and comment are required" });
    }

    if (!(await B2BProduct.exists({ _id: productId }))) {
      await discard();
      return res.status(404).json({ message: "Product not found" });
    }
    if (!(await hasPurchased(who, productId))) {
      await discard();
      return res.status(403).json({
        message: "You can review a product once your order for it has been delivered.",
      });
    }
    if (await Review.exists({ productId, reviewerId: who.id })) {
      await discard();
      return res.status(409).json({ message: "You have already reviewed this product" });
    }

    const name = await reviewerName(who);
    if (!name) {
      await discard();
      return res.status(401).json({ message: "Account not found" });
    }

    await removeFiles(all.filter((f) => !images.includes(f)));

    const review = await Review.create({
      productId,
      name,
      rating,
      comment,
      reviewerId: who.id,
      reviewerType: who.type,
      images: images.map((f) => `/uploads/${f.filename}`),
    });

    res.status(201).json({ message: "Review added successfully", review });
  } catch {
    await discard();
    res.status(500).json({ message: "Review create failed" });
  }
});

/* GET PRODUCT REVIEWS — verified purchases only (old open reviews hidden) */
router.get("/:productId", async (req, res) => {
  try {
    const reviews = await Review.find({
      productId: req.params.productId,
      reviewerId: { $exists: true, $ne: null },
    }).sort({ createdAt: -1 });
    res.json(reviews);
  } catch {
    res.status(500).json({ message: "Reviews fetch failed" });
  }
});

export default router;
