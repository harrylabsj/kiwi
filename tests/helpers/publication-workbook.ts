import { buildStoredZip } from "../../src/fs/office-xml.js";

// The first tab also looks publishable. Its private values must never be selected by accident.
export function publicationWorkbook({
  state = "visible",
  name = "商品 & 新品",
  relation = "worksheets/sheet7.xml",
  targetMode = "Internal",
  price = "19.95",
  tag = "",
  extra = "",
} = {}) {
  const row = (number: number, cells: string[]) =>
    '<row r="' +
    number +
    '">' +
    cells
      .map(
        (value, i) =>
          '<c r="' +
          String.fromCharCode(65 + i) +
          number +
          '" t="inlineStr"><is><t>' +
          value +
          "</t></is></c>",
      )
      .join("") +
    "</row>";
  const sheet = (title: string, value: string) =>
    "<worksheet><sheetData>" +
    row(1, ["商品名", "单价", "成本"]) +
    row(4, [title, value, "内部金额"]) +
    "</sheetData></worksheet>";
  const type = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
  return buildStoredZip([
    {
      name: "xl/workbook.xml",
      content:
        '<workbook><sheets><sheet name="内部成本" state = "' +
        state +
        '" r:id="rId1"/><sheet r:id="rId9" name="' +
        name.replace(/&/g, "&amp;") +
        '" ' +
        tag +
        "/></sheets></workbook>",
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content:
        '<Relationships><Relationship Id="rId1" Type="' +
        type +
        '" Target="worksheets/sheet1.xml"/><Relationship Target="' +
        relation +
        '" TargetMode="' +
        targetMode +
        '" Type="' +
        type +
        '" Id="rId9"/>' +
        extra +
        "</Relationships>",
    },
    { name: "xl/worksheets/sheet1.xml", content: sheet("保密采购", "0.01") },
    { name: "xl/worksheets/sheet7.xml", content: sheet("公开商品", price) },
  ]);
}
