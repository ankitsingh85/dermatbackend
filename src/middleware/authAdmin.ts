import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import Admin from "../models/admin";

export interface AdminAuthRequest extends Request {
  admin?: { id: string; role: string };
}

const readAdminFromToken = async (req: Request) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;

  try {
    const decoded = jwt.verify(
      authHeader.split(" ")[1],
      process.env.JWT_SECRET || "secret"
    ) as { id: string; role: string };
    if (!decoded?.id) return null;

    // Admin roles are free text (superadmin/admin/manager/custom), so the
    // only reliable check is that the token's id is a real Admin account.
    const exists = await Admin.exists({ _id: decoded.id });
    return exists ? { id: decoded.id, role: decoded.role } : null;
  } catch {
    return null;
  }
};

/** Requires a valid admin JWT (the `token` cookie set by /adminlogin, sent
 * as `Authorization: Bearer <token>`). */
export const adminAuth = async (
  req: AdminAuthRequest,
  res: Response,
  next: NextFunction
) => {
  const admin = await readAdminFromToken(req);
  if (!admin) {
    return res.status(401).json({ message: "Admin authorization required" });
  }
  req.admin = admin;
  next();
};

/** Same as adminAuth but never rejects — just sets req.admin when present. */
export const optionalAdminAuth = async (
  req: AdminAuthRequest,
  _res: Response,
  next: NextFunction
) => {
  const admin = await readAdminFromToken(req);
  if (admin) req.admin = admin;
  next();
};
