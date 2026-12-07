import express, { Request, Response } from "express";
import fs from "fs";
import path from "path";
import B2BOffer, { B2B_OFFER_SLOTS, B2B_OFFER_SLOT_LABELS } from "../models/b2bOffer";
import upload from "../middleware/uploads";
import { adminAuth } from "../middleware/authAdmin";

const router = express.Router();

const getUploadedPath = (file?: Express.Multer.File) =>
  file ? `/uploads/${file.filename}` : "";

const deleteStoredFile = async (storedPath?: string | null) => {
  if (!storedPath || !storedPath.startsWith("/uploads/")) return;
  try {
    await fs.promises.unlink(path.join(process.cwd(), storedPath.replace(/^\//, "")));
  } catch {
    // already gone
  }
};

const isSlot = (value: string) => (B2B_OFFER_SLOTS as readonly string[]).includes(value);

// Always returns all three slots (empty ones have no image yet).
const loadSlots = async () => {
  const rows = await B2BOffer.find().lean();
  const bySlot = new Map(rows.map((r: any) => [r.slot, r]));
  return B2B_OFFER_SLOTS.map((slot) => ({
    slot,
    label: B2B_OFFER_SLOT_LABELS[slot],
    imageUrl: "",
    title: "",
    isActive: true,
    ...(bySlot.get(slot) || {}),
  }));
};

// Admin: all three slots.
router.get("/", adminAuth, async (_req: Request, res: Response) => {
  try {
    res.json(await loadSlots());
  } catch (err: any) {
    res.status(500).json({ message: "Failed to fetch B2B offers", error: err.message });
  }
});

// Public: only slots that have an image and are active, in fixed order.
router.get("/active", async (_req: Request, res: Response) => {
  try {
    const slots = await loadSlots();
    res.json(slots.filter((s: any) => s.imageUrl && s.isActive !== false));
  } catch (err: any) {
    res.status(500).json({ message: "Failed to fetch B2B offers", error: err.message });
  }
});

// Admin: set / replace a slot's banner (and optional title / active flag).
router.put("/:slot", adminAuth, upload.single("image"), async (req: Request, res: Response) => {
  try {
    const slot = String(req.params.slot);
    if (!isSlot(slot)) {
      if (req.file) await deleteStoredFile(getUploadedPath(req.file));
      return res.status(400).json({ message: "Unknown offer slot" });
    }

    const existing: any = await B2BOffer.findOne({ slot });
    if (!existing && !req.file) {
      return res.status(400).json({ message: "Image is required" });
    }

    const set: Record<string, unknown> = {};
    if (req.file) set.imageUrl = getUploadedPath(req.file);
    if (req.body.title !== undefined) set.title = String(req.body.title).trim();
    if (req.body.isActive !== undefined) set.isActive = String(req.body.isActive) !== "false";

    const saved = await B2BOffer.findOneAndUpdate(
      { slot },
      { $set: set, $setOnInsert: { slot } },
      { new: true, upsert: true }
    );
    if (req.file && existing?.imageUrl) await deleteStoredFile(existing.imageUrl);
    res.json(saved);
  } catch (err: any) {
    if (req.file) await deleteStoredFile(getUploadedPath(req.file));
    res.status(500).json({ message: "Failed to save B2B offer", error: err.message });
  }
});

// Admin: remove a slot's banner.
router.delete("/:slot", adminAuth, async (req: Request, res: Response) => {
  try {
    const slot = String(req.params.slot);
    if (!isSlot(slot)) return res.status(400).json({ message: "Unknown offer slot" });
    const existing: any = await B2BOffer.findOneAndDelete({ slot });
    if (existing?.imageUrl) await deleteStoredFile(existing.imageUrl);
    res.json({ message: "B2B offer removed" });
  } catch (err: any) {
    res.status(500).json({ message: "Failed to delete B2B offer", error: err.message });
  }
});

export default router;
