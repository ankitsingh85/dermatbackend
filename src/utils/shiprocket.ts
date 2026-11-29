/**
 * Thin client for the Shiprocket external API.
 * Docs: https://apidocs.shiprocket.in/
 *
 * Credentials come from env (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD) — this
 * must be a Shiprocket "API user" (Settings -> API), not the main login.
 * The auth token is valid for 10 days; it's cached in memory and refreshed
 * automatically (and once more on a 401).
 */

const BASE_URL = "https://apiv2.shiprocket.in/v1/external";
const TOKEN_TTL_MS = 9 * 24 * 60 * 60 * 1000; // refresh a day before expiry

let cachedToken: { value: string; expiresAt: number } | null = null;
let pendingLogin: Promise<string> | null = null;

export class ShiprocketError extends Error {
  status: number;
  details: unknown;
  constructor(message: string, status = 500, details?: unknown) {
    super(message);
    this.name = "ShiprocketError";
    this.status = status;
    this.details = details;
  }
}

export const isShiprocketConfigured = () =>
  Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD);

const login = async (): Promise<string> => {
  if (!isShiprocketConfigured()) {
    throw new ShiprocketError("Shiprocket credentials are not configured", 500);
  }
  const res = await fetch(`${BASE_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: process.env.SHIPROCKET_EMAIL,
      password: process.env.SHIPROCKET_PASSWORD,
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new ShiprocketError(
      data?.message || "Shiprocket login failed",
      res.status || 500,
      data
    );
  }
  cachedToken = { value: data.token, expiresAt: Date.now() + TOKEN_TTL_MS };
  return data.token;
};

const getToken = async (forceRefresh = false): Promise<string> => {
  if (!forceRefresh && cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.value;
  }
  // Share one in-flight login between concurrent callers.
  if (!pendingLogin) {
    pendingLogin = login().finally(() => {
      pendingLogin = null;
    });
  }
  return pendingLogin;
};

/** Shiprocket returns errors in several shapes — flatten to one message. */
const extractErrorMessage = (data: any, fallback: string) => {
  if (!data) return fallback;
  if (typeof data.message === "string" && data.message) return data.message;
  if (data.errors && typeof data.errors === "object") {
    const parts = Object.values(data.errors)
      .flat()
      .map((v) => String(v))
      .filter(Boolean);
    if (parts.length) return parts.join("; ");
  }
  if (typeof data.error === "string") return data.error;
  return fallback;
};

const request = async <T = any>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  retried = false
): Promise<T> => {
  const token = await getToken(retried);
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 401 && !retried) {
    cachedToken = null;
    return request<T>(method, path, body, true);
  }

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ShiprocketError(
      extractErrorMessage(data, `Shiprocket request failed (${res.status})`),
      res.status,
      data
    );
  }
  return data as T;
};

/* ------------------------------------------------------------------ */
/* Types (only the fields we use)                                      */
/* ------------------------------------------------------------------ */

export interface ShiprocketOrderItem {
  name: string;
  sku: string;
  units: number;
  selling_price: number;
  discount?: number;
  hsn?: string | number;
}

export interface ShiprocketCreateOrderPayload {
  order_id: string;
  order_date: string; // "YYYY-MM-DD HH:mm"
  pickup_location: string;
  billing_customer_name: string;
  billing_last_name?: string;
  billing_address: string;
  billing_address_2?: string;
  billing_city: string;
  billing_pincode: string;
  billing_state: string;
  billing_country: string;
  billing_email: string;
  billing_phone: string;
  shipping_is_billing: boolean;
  order_items: ShiprocketOrderItem[];
  payment_method: "Prepaid" | "COD";
  sub_total: number;
  total_discount?: number;
  length: number;
  breadth: number;
  height: number;
  weight: number;
}

/* ------------------------------------------------------------------ */
/* API calls                                                           */
/* ------------------------------------------------------------------ */

export const createAdhocOrder = (payload: ShiprocketCreateOrderPayload) =>
  request<{
    order_id: number;
    shipment_id: number;
    status: string;
    status_code: number;
    awb_code?: string;
    courier_company_id?: number;
    courier_name?: string;
  }>("POST", "/orders/create/adhoc", payload);

export const assignAwb = (shipmentId: number, courierId?: number) =>
  request<any>("POST", "/courier/assign/awb", {
    shipment_id: shipmentId,
    ...(courierId ? { courier_id: courierId } : {}),
  });

export const generatePickup = (shipmentId: number) =>
  request<any>("POST", "/courier/generate/pickup", { shipment_id: [shipmentId] });

export const generateLabel = (shipmentId: number) =>
  request<{ label_created?: number; label_url?: string; response?: string }>(
    "POST",
    "/courier/generate/label",
    { shipment_id: [shipmentId] }
  );

export const generateInvoice = (srOrderId: number) =>
  request<{ is_invoice_created?: boolean; invoice_url?: string }>(
    "POST",
    "/orders/print/invoice",
    { ids: [srOrderId] }
  );

export const cancelOrders = (srOrderIds: number[]) =>
  request<any>("POST", "/orders/cancel", { ids: srOrderIds });

export const trackByAwb = (awb: string) =>
  request<any>("GET", `/courier/track/awb/${encodeURIComponent(awb)}`);

export const trackByShipment = (shipmentId: number) =>
  request<any>("GET", `/courier/track/shipment/${shipmentId}`);

export const checkServiceability = (params: {
  pickupPostcode: string;
  deliveryPostcode: string;
  weightKg: number;
  cod?: boolean;
}) =>
  request<any>(
    "GET",
    `/courier/serviceability/?pickup_postcode=${encodeURIComponent(
      params.pickupPostcode
    )}&delivery_postcode=${encodeURIComponent(params.deliveryPostcode)}&weight=${
      params.weightKg
    }&cod=${params.cod ? 1 : 0}`
  );

export const getPickupLocations = async () => {
  const data = await request<any>("GET", "/settings/company/pickup");
  const list: any[] = data?.data?.shipping_address || [];
  return list.map((l) => ({
    name: String(l.pickup_location || ""),
    pincode: String(l.pin_code || ""),
    city: String(l.city || ""),
    state: String(l.state || ""),
    address: String(l.address || ""),
    phone: String(l.phone || ""),
    status: l.status,
  }));
};

export const publicTrackingUrl = (awb?: string) =>
  awb ? `https://shiprocket.co/tracking/${encodeURIComponent(awb)}` : undefined;
