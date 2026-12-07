import mongoose, { Schema, Document } from "mongoose";
import type { ClinicAddress } from "../utils/clinicAddresses";

interface IDoctor {
  name: string;
  regNo: string;
  specialization: string;
}

export interface IClinicWorkingHours {
  openTime: string; // e.g. "09:00"
  closeTime: string; // e.g. "18:00"
  days: string[]; // working days, e.g. ["Monday", "Tuesday", ...]
  offDays: string[]; // clinic-off days, e.g. ["Sunday"]
}

export interface IClinic extends Document {
  cuc: string;
  clinicName: string;
  slug?: string;
  clinicType?: string;
  ownerName?: string;
  website?: string;
  dermaCategory: mongoose.Types.ObjectId;
  clinicLogo?: string;
  bannerImage?: string;
  specialOffers?: string[];
  rateCard?: string[];
  photos?: string[];
  video?: string;
  certifications?: string[];
  doctors: IDoctor[];
  address?: string;
  addresses?: ClinicAddress[];
  city?: string;
  services?: string;
  sector?: string;
  pincode?: string;
  mapLink?: string;
  contactNumber: string;
  whatsapp?: string;
  email?: string;
  workingHours?: IClinicWorkingHours;
  gstNumber?: string;
  licenseNo?: string;
  experience?: string;
  treatmentsAvailable?: string;
  availableServices?: string;
  // Multi-select against the admin-managed ClinicService catalog — what
  // actually drives the public clinic page's Services tab now, replacing
  // the legacy free-text availableServices for clinics that have picked
  // from the catalog.
  clinicServices?: mongoose.Types.ObjectId[];
  consultationFee?: string;
  bookingMode?: string;
  clinicDescription?: string;
  instagram?: string;
  linkedin?: string;
  facebook?: string;
  standardPlanLink?: string;
  clinicStatus?: string;
  verifiedBadge?: boolean;
  isActive?: boolean;
    latitude?: number;
  longitude?: number;

  // Admin-curated "Recommended Clinic" flag — set from the admin panel's
  // Recommended Clinic tab, independent of verifiedBadge/isActive. Used to
  // surface a hand-picked list of clinics (filterable by city/sector)
  // rather than relying purely on distance-based ranking.
  isRecommended?: boolean;
  // Manual display rank among recommended clinics — lower shows first
  // (1, 2, 3, ...). Only meaningful while isRecommended is true; whichever
  // recommended clinics end up within a visitor's radius are then sorted
  // by this, so it effectively ranks "#1, #2, #3" per location without
  // needing a separate per-city ranking table.
  recommendedOrder?: number;

  // Admin's manual override on top of whether the clinic has an active
  // subscription — "auto" defers to the subscription, "enabled"/"disabled"
  // force the feature on/off regardless of plan status. Same pattern used
  // for all three subscription-gated perks.
  whatsappOverride?: "auto" | "enabled" | "disabled";
  leadAccessOverride?: "auto" | "enabled" | "disabled";
  verifiedBadgeOverride?: "auto" | "enabled" | "disabled";
  callButtonOverride?: "auto" | "enabled" | "disabled";

  // Admin approval gate for self-registered clinics. New signups start
  // "pending" and can't log in until an admin approves them; rejected
  // clinics are told why (rejectionReason) and can't log in either.
  approvalStatus?: "pending" | "approved" | "rejected";
  rejectionReason?: string;
  approvedAt?: Date;

  // Profile edits made by the clinic itself are NOT applied directly: they
  // are parked here until an admin approves them (see PUT /clinics/:id).
  pendingUpdate?: {
    data: Record<string, any>;
    fields: string[];
    requestedAt: Date;
    status: "pending" | "rejected";
    rejectionReason?: string;
  } | null;
  // Outcome of the most recent admin decision on a profile-change request.
  updateReview?: {
    status: "approved" | "rejected";
    at: Date;
    reason?: string;
    fields: string[];
    requestedAt?: Date;
  } | null;

  // Set only when this clinic was created via a B2BUser's "Become a
  // Clinic" conversion. The B2BUser account stays fully usable until an
  // admin approves this clinic (see clinicRoutes.ts's /approve route,
  // which deletes the B2BUser at that point) — see BusinessAuthController
  // for how login resolution treats a still-pending conversion clinic.
  convertedFromB2BUserId?: mongoose.Types.ObjectId;
}

const DoctorSchema = new Schema<IDoctor>(
  {
    name: { type: String, required: true },
    regNo: { type: String, required: true },
    specialization: { type: String, required: true },
  },
  { _id: false }
);

const ClinicAddressSchema = new Schema<ClinicAddress>(
  {
    type: { type: String, default: "Clinic" },
    address: { type: String, default: "" },
    fullName: { type: String, default: "" },
    mobileNo: { type: String, default: "" },
    houseNo: { type: String, default: "" },
    street: { type: String, default: "" },
    localArea: { type: String, default: "" },
    pincode: { type: String, default: "" },
    district: { type: String, default: "" },
    state: { type: String, default: "" },
  },
  { _id: false }
);

const ClinicWorkingHoursSchema = new Schema<IClinicWorkingHours>(
  {
    openTime: { type: String, default: "" },
    closeTime: { type: String, default: "" },
    days: { type: [String], default: [] },
    offDays: { type: [String], default: [] },
  },
  { _id: false }
);

const ClinicSchema = new Schema<IClinic>(
  {
    cuc: { type: String, required: true, unique: true },

    clinicName: { type: String, required: true },
    slug: { type: String, unique: true, sparse: true, trim: true },
    clinicType: String,
    ownerName: String,
    website: String,

    dermaCategory: {
      type: Schema.Types.ObjectId,
      ref: "ClinicCategory",
      required: true,
    },

     latitude: {
      type: Number,
      default: null,
    },

    longitude: {
      type: Number,
      default: null,
    },

    clinicLogo: String,
    bannerImage: String,
    specialOffers: [String],
    rateCard: [String],
    photos: [String],
    video: String,
    certifications: [String],

    doctors: [DoctorSchema],

    address: { type: String },
    addresses: { type: [ClinicAddressSchema], default: [] },
    city: String,
    services: String,
    sector: String,
    pincode: String,
    mapLink: String,

    // contactNumber and whatsapp are required by the admin "Create Clinic"
    // form/route, but not enforced here at the schema level — clinic
    // self-registration (ClinicAuthController) treats WhatsApp as
    // optional, and both flows share this model.
    contactNumber: { type: String, required: true, trim: true },
    whatsapp: { type: String, trim: true },
    email: { type: String },

    workingHours: { type: ClinicWorkingHoursSchema, default: () => ({}) },

    gstNumber: { type: String, trim: true, uppercase: true },
    licenseNo: String,
    experience: String,

    treatmentsAvailable: String,
    availableServices: String,
    clinicServices: {
      type: [{ type: Schema.Types.ObjectId, ref: "ClinicService" }],
      default: [],
    },

    consultationFee: String,
    bookingMode: String,

    clinicDescription: String,

    instagram: String,
    linkedin: String,
    facebook: String,

    standardPlanLink: String,

    clinicStatus: { type: String, default: "Open" },
    verifiedBadge: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    isRecommended: { type: Boolean, default: false, index: true },
    recommendedOrder: { type: Number },
    whatsappOverride: {
      type: String,
      enum: ["auto", "enabled", "disabled"],
      default: "auto",
    },
    leadAccessOverride: {
      type: String,
      enum: ["auto", "enabled", "disabled"],
      default: "auto",
    },
    verifiedBadgeOverride: {
      type: String,
      enum: ["auto", "enabled", "disabled"],
      default: "auto",
    },
    callButtonOverride: {
      type: String,
      enum: ["auto", "enabled", "disabled"],
      default: "auto",
    },

    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    rejectionReason: { type: String, default: "" },
    approvedAt: { type: Date },

    updateReview: {
      type: new Schema(
        {
          status: { type: String, enum: ["approved", "rejected"] },
          at: { type: Date, default: Date.now },
          reason: { type: String, default: "" },
          fields: { type: [String], default: [] },
          requestedAt: { type: Date },
        },
        { _id: false }
      ),
      default: undefined,
    },

    pendingUpdate: {
      type: new Schema(
        {
          data: { type: Schema.Types.Mixed, default: {} },
          fields: { type: [String], default: [] },
          requestedAt: { type: Date, default: Date.now },
          status: { type: String, enum: ["pending", "rejected"], default: "pending" },
          rejectionReason: { type: String, default: "" },
        },
        { _id: false, minimize: false }
      ),
      default: undefined,
    },

    convertedFromB2BUserId: {
      type: Schema.Types.ObjectId,
      ref: "B2BUser",
      required: false,
    },
  },
  { timestamps: true }
);

export default mongoose.models.Clinic ||
  mongoose.model<IClinic>("Clinic", ClinicSchema);