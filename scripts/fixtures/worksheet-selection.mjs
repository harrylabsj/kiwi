import { buildStoredZip, xmlEscape } from "../../dist/fs/office-xml.js";

// Two visible tabs with plausible product headers. Neither tab name, the cost
// values nor the first worksheet may cross the local adapter boundary.
export function namedWorkbook(name, worksheet) {
  const type = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
  return buildStoredZip([
    {
      name: "xl/workbook.xml",
      content:
        '<workbook><sheets><sheet name="私有采购" sheetId="1" r:id="rId1"/>' +
        '<sheet name="' +
        xmlEscape(name) +
        '" sheetId="2" r:id="rId4"/></sheets></workbook>',
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content:
        "<Relationships>" +
        '<Relationship Id="rId1" Type="' +
        type +
        '" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Target="/xl/worksheets/sheet2.xml" Type="' +
        type +
        '" Id="rId4"/></Relationships>',
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content:
        '<worksheet><sheetData><row r="1">' +
        '<c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c>' +
        '</row><row r="2"><c r="A2" t="inlineStr"><is><t>禁止上传的样品</t></is></c>' +
        '<c r="B2"><v>0.01</v></c></row></sheetData></worksheet>',
    },
    { name: "xl/worksheets/sheet2.xml", content: worksheet },
  ]);
}
