import express, { Request, Response } from "express";
import jwt from "jsonwebtoken";
import B2BEnquiry, { ENQUIRY_STATUSES, ENQUIRY_TYPES } from "../models/b2bEnquiry";
import { adminAuth } from "../middleware/authAdmin";

const router = express.Router();

// Best-effort: identify the signed-in clinic / doctor / B2B user (if any).
const readRequester = (req: Request) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.split(" ")[1], process.env.JWT_SECRET || "secret") as {
      id?: string;
      role?: string;
    };
    return decoded?.id ? { id: String(decoded.id), role: String(decoded.role || "") } : null;
  } catch {
    return null;
  }
};

// Raise an enquiry (clinic / doctor / B2B user).
router.post("/", async (req: Request, res: Response) => {
  try {
    const type = String(req.body.type || "");
    const name = String(req.body.name || "").trim();
    const phone = String(req.body.phone || "").replace(/\D/g, "").slice(-10);
    const email = String(req.body.email || "").trim();
    const requirement = String(req.body.requirement || "").trim();

    if (!(ENQUIRY_TYPES as readonly string[]).includes(type)) {
      return res.status(400).json({ message: "Invalid enquiry type" });
    }
    if (!name) return res.status(400).json({ message: "Name is required" });
    if (phone.length !== 10) {
      return res.status(400).json({ message: "Enter a valid 10-digit contact number" });
    }
    if (email && !/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ message: "Enter a valid email address" });
    }
    if (requirement.length < 5) {
      return res.status(400).json({ message: "Please describe your requirement" });
    }

    const requester = readRequester(req);
    const enquiry = await B2BEnquiry.create({
      type,
      name,
      phone,
      email,
      clinicName: String(req.body.clinicName || "").trim(),
      city: String(req.body.city || "").trim(),
      requirement,
      quantity: String(req.body.quantity || "").trim(),
      requesterRole: requester?.role || String(req.body.requesterRole || "").slice(0, 20),
      requesterId: requester?.id || "",
    });
    res.status(201).json({ message: "Enquiry raised successfully", enquiryCode: enquiry.enquiryCode });
  } catch (err: any) {
    res.status(500).json({ message: "Failed to raise enquiry", error: err.message });
  }
});

// Admin: list enquiries (newest first).
router.get("/", adminAuth, async (_req: Request, res: Response) => {
  try {
    res.json(await B2BEnquiry.find().sort({ createdAt: -1 }).lean());
  } catch (err: any) {
    res.status(500).json({ message: "Failed to fetch enquiries", error: err.message });
  }
});

// Admin: count of new enquiries (sidebar badge).
router.get("/summary", adminAuth, async (_req: Request, res: Response) => {
  try {
    const rows = await B2BEnquiry.find({ status: "new" })
      .sort({ createdAt: -1 })
      .limit(1)
      .select("name enquiryCode")
      .lean();
    const count = await B2BEnquiry.countDocuments({ status: "new" });
    res.json({ count, latest: rows[0] || null });
  } catch {
    res.status(500).json({ message: "Failed to load enquiry summary" });
  }
});

// Admin: update status / notes.
router.patch("/:id", adminAuth, async (req: Request, res: Response) => {
  try {
    const update: Record<string, unknown> = {};
    if (req.body.status !== undefined) {
      if (!(ENQUIRY_STATUSES as readonly string[]).includes(String(req.body.status))) {
        return res.status(400).json({ message: "Invalid status" });
      }
      update.status = req.body.status;
    }
    if (req.body.adminNotes !== undefined) update.adminNotes = String(req.body.adminNotes).trim();
    const saved = await B2BEnquiry.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!saved) return res.status(404).json({ message: "Enquiry not found" });
    res.json(saved);
  } catch (err: any) {
    res.status(500).json({ message: "Failed to update enquiry", error: err.message });
  }
});

router.delete("/:id", adminAuth, async (req: Request, res: Response) => {
  try {
    const deleted = await B2BEnquiry.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: "Enquiry not found" });
    res.json({ message: "Enquiry deleted" });
  } catch (err: any) {
    res.status(500).json({ message: "Failed to delete enquiry", error: err.message });
  }
});

export default router;
