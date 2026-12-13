export const STORE_NAME_READ = "kiwi_merchant_store_names";
export const STORE_NAME_REVIEW = "kiwi_merchant_review_display_name";
export type StoreNameInput =
  | { action: "read" }
  | { action: "preview"; display_name: string }
  | {
      action: "review_internal";
      display_name: string;
      current_display_name: string;
      current_card_name: string;
      card_revision: number;
    }
  | { action: "receipt"; review_id: string };
export const isNameReview = (v: unknown): v is string =>
  typeof v === "string" && /^name_[a-f0-9]{48}$/.test(v);
export const safeName = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 80 &&
  v.trim() === v &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
export function validStoreName(v: Record<string, unknown>): v is StoreNameInput {
  const keys = Object.keys(v).sort().join();
  if (v.action === "read") return keys === "action";
  if (v.action === "preview")
    return (
      keys === "action,display_name" &&
      safeName(v.display_name) &&
      v.display_name !== "待设置商家名称"
    );
  if (v.action === "review_internal") {
    return (
      keys === "action,card_revision,current_card_name,current_display_name,display_name" &&
      safeName(v.display_name) &&
      v.display_name !== "待设置商家名称" &&
      safeName(v.current_display_name) &&
      safeName(v.current_card_name) &&
      typeof v.card_revision === "number" &&
      Number.isSafeInteger(v.card_revision) &&
      v.card_revision > 0
    );
  }
  return v.action === "receipt" && keys === "action,review_id" && isNameReview(v.review_id);
}
