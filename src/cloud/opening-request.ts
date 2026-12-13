import { createHash } from "node:crypto";
import { isWorkbuddyAppOrigin } from "./access/workbuddy-share-link.js";

/** This non-secret install request may start enrollment. Only Catalog can
 * authorize it, after independent account, deployment and card verification. */
export interface NewStoreRequest {
  app_id: string;
  runtime_owner: string;
  origin: string;
  store_name: string;
  created_at: string;
}

export function parseNewStoreRequest(raw: unknown): NewStoreRequest {
  const request = raw as NewStoreRequest;
  if (
    !request ||
    typeof request !== "object" ||
    Object.keys(request).sort().join(",") !== "app_id,created_at,origin,runtime_owner,store_name" ||
    Object.values(request).some((v) => typeof v !== "string") ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(request.app_id) ||
    !/^merchant-[a-f0-9]{32}$/.test(request.runtime_owner) ||
    !request.store_name.trim() ||
    /[\p{Cc}]/u.test(request.store_name) ||
    request.store_name.length > 80 ||
    !Number.isFinite(Date.parse(request.created_at)) ||
    !URL.canParse(request.origin) ||
    new URL(request.origin).origin !== request.origin ||
    !isWorkbuddyAppOrigin(new URL(request.origin))
  ) {
    throw new Error("自动开店请求格式无效");
  }
  return request;
}

/** A deployment correlation value only. This never grants access or proves ownership. */
export function openingId(request: NewStoreRequest): string {
  const identity = [
    request.origin,
    request.app_id,
    request.runtime_owner,
    request.created_at,
    request.store_name,
  ];
  return "install_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
