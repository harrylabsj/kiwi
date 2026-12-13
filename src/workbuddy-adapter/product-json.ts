import { extname, isAbsolute } from "node:path";
import { JsonImportError, parseLegacyProducts, JSON_TABLE_BYTES } from "../cloud/product-json.js";
import { readSelectedFileBytes } from "./publish-excel.js";

export function checkProductJson(file: string) {
  const local = { local_only: true, uploaded: false, store_checked: false };
  try {
    if (!isAbsolute(file) || extname(file).toLowerCase() !== ".json")
      throw new JsonImportError("JSON_FILE");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(
      readSelectedFileBytes(file, JSON_TABLE_BYTES),
    );
    const table = parseLegacyProducts(raw);
    return {
      ...local,
      status: "checked",
      count: table.products.length,
      rows: table.products.map((item, i) => ({
        row: i + 1,
        stock: item.stock === undefined ? "unspecified" : item.stock === 0 ? "zero" : "positive",
        public_details: item.public_details !== undefined,
        supply_note: item.supply_note !== undefined,
        paused: item.status === "paused",
        test: item.test === true,
      })),
    };
  } catch (error) {
    return {
      ...local,
      status: "invalid",
      code: error instanceof JsonImportError ? error.code : "CHECK_JSON_FILE",
      ...(error instanceof JsonImportError && error.row ? { row: error.row } : {}),
    };
  }
}
