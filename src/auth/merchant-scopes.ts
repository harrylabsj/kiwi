/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 商家实例 OAuth scope 词表（单实例 MCP）。
 *
 * 独立成模块，避免 MCP 工具层为了一个常量引入整个 OAuth 服务器实现。
 */

/** 读取商家实例商品、报价规则与磋商。 */
export const MERCHANT_READ_SCOPE = "merchant:read";

/** 执行商家写操作（仍需逐次确认）。 */
export const MERCHANT_WRITE_SCOPE = "merchant:write";

/**
 * 店主金额 scope：**不在缺省 scope 中**，实例必须显式启用，客户端必须显式
 * 申请，且管理会话角色为 owner 才签发。
 */
export const MERCHANT_OWNER_SCOPE = "merchant:owner";

/** Separate owner opt-in. Existing read, write and amount scopes never grant publication. */
/** An owner selects one integer ceiling per authorization. No implicit delegation. */
export function pricingScope(percent:number):string {
  if(!Number.isInteger(percent)||percent<0||percent>100)throw new Error("invalid discount ceiling");
  return "merchant:discount-limit-"+percent;
}
export const PRICING_SCOPES=Array.from({length:101},(_,i)=>pricingScope(i));
export function pricingCeiling(scopes?:readonly string[]):number|undefined {
  const selected=scopes?.filter(scope=>PRICING_SCOPES.includes(scope));
  return selected?.length===1 ? PRICING_SCOPES.indexOf(selected[0]!) : undefined;
}
/** Grant for the per-SKU quantity rule, independent of regular discount permissions. */
export function bulkScope(percent:number):string {
  if(!Number.isInteger(percent)||percent<0||percent>100)throw new Error("invalid bulk ceiling");
  return "merchant:bulk-limit-"+percent;
}
export const BULK_SCOPES=Array.from({length:101},(_,i)=>bulkScope(i));
export function bulkCeiling(scopes?:readonly string[]):number|undefined {
  const selected=scopes?.filter(scope=>BULK_SCOPES.includes(scope));
  return selected?.length===1 ? BULK_SCOPES.indexOf(selected[0]!) : undefined;
}
export const QUESTIONS_SCOPE="merchant:questions-read";
export const RESPONSES_SCOPE="merchant:questions-manage";
export const AUTO_QUOTE_SCOPE="merchant:auto-quote-control";
export const QUOTE_TERMS_SCOPE="merchant:quote-terms";
export const CHANNEL_READ_SCOPE="merchant:channels-read";
export const DISPLAY_SCOPE = "merchant:display-name";
export const PROMOTION_DRAFT_SCOPE = "merchant:promotion-prepare";
export const TRIAL_SCOPE = "merchant:trial-inquiry";
export const INQUIRY_SCOPE="merchant:public-inquiry-control";
export const RECEPTION_SCOPE="merchant:reception-control";
export const LEGACY_COUNTER_SCOPE="merchant:legacy-counter-review";
export const COUNTER_REVIEW_SCOPE="merchant:counter-review";
export const LISTING_SCOPE = "merchant:listing-manage";
export const PRODUCT_RENEW_SCOPE = "merchant:product-renewal";
export const PRODUCT_EDIT_SCOPE = "merchant:product-edit";
// A display hint in opaque OAuth state, not a scope or a grant. The desktop
// only accepts the exact random state it issued for the selected workbook.
export const FIRST_EXCEL_STATE_PREFIX="kw_first_excel_";
export const EXISTING_EXCEL_STATE_PREFIX={add:"kw_store_add_",update:"kw_store_update_"} as const;
export const EXCEL_PUBLISH_SCOPE = "merchant:excel-publish";
export const ACTIVITY_MANAGE_SCOPE = "merchant:activity-manage";
export const ACTIVITY_RECORD_SCOPE = "merchant:activity-record";
export const ACTIVITY_READ_SCOPE = "merchant:activity-read";

/** 单实例缺省 scope（与 MerchantOAuthServer 的历史默认一致）。 */
export const DEFAULT_MERCHANT_SCOPES: readonly string[] = [
  MERCHANT_READ_SCOPE,
  MERCHANT_WRITE_SCOPE,
];

/** 按实例配置生成 OAuth scope 白名单；owner 默认关闭。 */
export function merchantOAuthScopes(ownerEnabled: boolean): string[] {
  return ownerEnabled ? [...DEFAULT_MERCHANT_SCOPES, MERCHANT_OWNER_SCOPE] : [...DEFAULT_MERCHANT_SCOPES];
}
