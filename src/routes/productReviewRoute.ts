import express from "express";
import ProductReview from "../models/productReview";

const router = express.Router();

/* The old open review endpoint is closed: anyone could post here without
   buying anything. Verified, purchase-only reviews are written from the
   customer's orders (POST /products/:id/reviews) and shown on the product
   page from the product itself. */
router.post("/", async (_req, res) => {
  return res.status(410).json({
    message:
      "Reviews can only be written by customers who purchased the product, from their orders.",
  });
});

/* Legacy, unverified reviews are no longer shown on product pages. */
router.get("/:productId", async (req, res) => {
  try {
    const reviews = await ProductReview.find({
      productId: req.params.productId,
    }).sort({ createdAt: -1 });
    res.json(reviews);
  } catch (error) {
    res.status(500).json({ message: "Failed loading reviews" });
  }
});

export default router;
