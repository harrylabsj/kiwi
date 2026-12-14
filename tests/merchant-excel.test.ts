import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, afterEach, it, expect, vi } from "vitest";
import { publicationWorkbook } from "./helpers/publication-workbook.js";
import { singleSheetXlsx } from "../src/fs/office-xml.js";
import { readPublicationSheet } from "../src/cloud/product-import-tabular.js";
import {
  checkSelectedWorkbook,
  readSelectedWorkbook,
  publishSelectedWorkbook,
} from "../src/workbuddy-adapter/publish-excel.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const book = (body: string, attrs = "") =>
  singleSheetXlsx(
    "商品",
    '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c>' +
      '<c r="C1" t="inlineStr"><is><t>进价</t></is></c></row><row r="2"/><row r="5" ' +
      attrs +
      ">" +
      '<c r="A5" t="inlineStr"><is><t>商品 A</t></is></c>' +
      body +
      "</row></sheetData></worksheet>",
  );
function workbook() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-excel-"));
  dirs.push(dir);
  const file = join(dir, "新品.xlsx");
  writeFileSync(file, book('<c r="B5"><v>7.50</v></c><c r="C5"><v>2.90</v></c>'));
  return { dir, file };
}
describe("WorkBuddy Excel 桌面入口", () => {
  it.each([
    ["商品名", ["price"]],
    ["单价", ["title"]],
    ["库存", ["title", "price"]],
  ] as const)("表头只有%s和私有列时，只报告缺失的标准字段", (header, missing) => {
    const { dir, file } = workbook();
    const csv = join(dir, "商品.csv");
    writeFileSync(csv, header + ",内部标记\n12,私有内容");
    writeFileSync(file, singleSheetXlsx("商品", '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>' + header + '</t></is></c>' +
      '<c r="B1" t="inlineStr"><is><t>内部标记</t></is></c></row>' +
      '<row r="2"><c r="A2"><v>12</v></c><c r="B2" t="inlineStr"><is><t>私有内容</t></is></c></row>' +
      '</sheetData></worksheet>'));
    for (const path of [file, csv]) {
      expect(checkSelectedWorkbook(path)).toEqual({
        status: "invalid", code: "MISSING_COLUMN", missing_fields: missing,
        local_only: true, uploaded: false, store_checked: false,
      });
    }
  });
  it("仅检查不联网，不回显价格、商品名、私有列或本机路径，保留真实行号",()=>{
    const {file}=workbook();
    const network=vi.spyOn(globalThis,"fetch");
    try{
      const result=checkSelectedWorkbook(file);
      expect(result).toMatchObject({status:"checked",local_only:true,store_checked:false,uploaded:false,
        ignored_columns:1,rows:[{row:5,stock:"unspecified",errors:[]}]});
      expect(JSON.stringify(result)).not.toMatch(/新品|商品 A|进价|2\.90|7\.50/);
      writeFileSync(file,book('<c r="B5"><v>7.508</v></c>'));
      expect(checkSelectedWorkbook(file)).toMatchObject({status:"invalid",rows:[{row:5,errors:["AMBIGUOUS_PRICE"]}]});
      expect(network).not.toHaveBeenCalled();
    }finally{network.mockRestore();}
  });
  it("只检查模式区分库存空白与零，标明原表中重复编号的位置",()=>{
    const {file}=workbook();
    const cells=(n:number,values:string[])=>'<row r="'+n+'">'+values.map((v,i)=>'<c r="'+String.fromCharCode(65+i)+n+'" t="inlineStr"><is><t>'+v+'</t></is></c>').join("")+'</row>';
    writeFileSync(file,singleSheetXlsx("商品",'<worksheet><sheetData>'+
      cells(1,["SKU","商品名","单价","库存","成本"])+cells(2,["ABC","第一件","13.20","","123456"])+
      cells(7,["XYZ","第二件","12.99","0","88888"])+cells(9,["ABC","重复编号","6","5","88888"])+
      '</sheetData></worksheet>'));
    const result=checkSelectedWorkbook(file);
    expect(result).toMatchObject({status:"invalid",ignored_columns:1,rows:[
      {row:2,stock:"unspecified",errors:[]},{row:7,stock:"zero",errors:[]},{row:9,stock:"positive",errors:["DUPLICATE_SKU"]}]});
    expect(JSON.stringify(result)).not.toMatch(/ABC|重复编号|第一件|123456|88888/);
  });
  it("不发送本机路径、成本、凭据或原始表格，保留真实行号", async () => {
    const { file } = workbook();
    const callTool = vi.fn(async () => ({
      isError: false,
      text: "",
      structuredContent: {
        status: "succeeded",
        saved: true,
        published: 1,
        rows: [{ row: 5, status: "succeeded" }],
      },
    }));
    const clientFor = vi.fn(async () => ({
      listTools: async () => [{ name: "kiwi_merchant_publish_excel" }],
      callTool,
    }));
    const result = await publishSelectedWorkbook(file, false, {
      ensureToken: async () => ({ scope: ["merchant:read", "merchant:excel-publish"] }),
      clientFor,
    });
    expect(result).toMatchObject({ status: "succeeded", ignored_columns: 1 });
    expect(callTool).toHaveBeenCalledWith("kiwi_merchant_publish_excel", {
      sheet: { fields: ["title", "price"], rows: [["商品 A", "7.50"]], numbers: [5], ignored: 1 },
      update_existing: false,
    });
    expect(JSON.stringify(callTool.mock.calls)).not.toContain(file);
  });
  it("空价格格不会把后一格的进价读成售价", () => {
    const sheet = readPublicationSheet(book('<c r="B5" s="1"/><c r="C5"><v>2.90</v></c>'));
    expect(sheet.rows).toEqual([["商品 A", ""]]);
  });
  it("拒绝公式缓存、隐藏行、软链与不明确路径", () => {
    const { file, dir } = workbook();
    expect(() => readPublicationSheet(book('<c r="B5"><f>1+2</f><v>3</v></c>'))).toThrow(/公式/);
    expect(() => readPublicationSheet(book('<c r="B5"><v>5</v></c>', 'hidden="1"'))).toThrow(
      /隐藏/,
    );
    const link = join(dir, "link.xlsx");
    symlinkSync(file, link);
    expect(() => readSelectedWorkbook(link)).toThrow();
    expect(() => readSelectedWorkbook("相对路径.xlsx")).toThrow();
  });
  it("旧权限不发送文件，未核实的结果不报成功，超时不自动重试", async () => {
    const { file } = workbook();
    const callTool = vi.fn(async () => ({
      text: "",
      isError: false,
      structuredContent: { status: "succeeded" },
    }));
    const clientFor = vi.fn(async () => ({
      listTools: async () => [{ name: "kiwi_merchant_publish_excel" }],
      callTool,
    }));
    const old = await publishSelectedWorkbook(file, false, {
      clientFor,
      ensureToken: async () => ({ scope: ["merchant:read", "merchant:write", "merchant:owner"] }),
    });
    expect(old.status).toBe("blocked");
    expect(clientFor).not.toHaveBeenCalled();
    const run = () =>
      publishSelectedWorkbook(file, false, {
        clientFor,
        ensureToken: async () => ({ scope: ["merchant:read", "merchant:excel-publish"] }),
      });
    expect((await run()).status).toBe("unknown");
    callTool.mockRejectedValueOnce(new Error(file));
    expect(await run()).toEqual({ status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
    expect(callTool).toHaveBeenCalledTimes(2);
  });
});

it("多表只取明确指定的可见表，唯一可见时自动选择，保留原行号", async () => {
  const { file } = workbook();
  const name = "商品 & 新品";
  const expected = { fields:["title","price"], numbers:[4], rows:[["公开商品","19.95"]], ignored:1 };
  for (const state of ["hidden","veryHidden"]) {
    const bytes = publicationWorkbook({state, relation:"/xl/worksheets/sheet7.xml"});
    expect(readPublicationSheet(bytes)).toEqual(expected);
    expect(() => readPublicationSheet(bytes,"内部成本")).toThrow();
  }
  writeFileSync(file,publicationWorkbook());
  expect(checkSelectedWorkbook(file)).toMatchObject({status:"invalid",code:"WORKSHEET_REQUIRED",uploaded:false});
  const result = checkSelectedWorkbook(file,name);
  expect(result).toMatchObject({status:"checked",rows:[{row:4}],ignored_columns:1});
  expect(JSON.stringify(result)).not.toMatch(/内部|保密|商品|19\.95|新品/);
  const callTool = vi.fn(async () => ({isError:false,text:"",structuredContent:{
    status:"succeeded",saved:true,published:1,rows:[{row:4,status:"succeeded"}]}}));
  const store = {ensureToken:async()=>({scope:["merchant:read","merchant:excel-publish"]}),
    clientFor:async()=>({listTools:async()=>[{name:"kiwi_merchant_publish_excel"}],callTool})};
  expect(await publishSelectedWorkbook(file,false,store)).toMatchObject({code:"WORKSHEET_REQUIRED"});
  expect(await publishSelectedWorkbook({file,worksheet:"不匹配"},false,store)).toMatchObject({code:"WORKSHEET_SELECTION"});
  expect(callTool).not.toHaveBeenCalled();
  await publishSelectedWorkbook({file,worksheet:name},false,store);
  expect(callTool).toHaveBeenCalledExactlyOnceWith("kiwi_merchant_publish_excel",{sheet:expected,update_existing:false});
});
it.each([
  {name:"内部成本"}, {relation:"../worksheets/sheet1.xml"}, {relation:"worksheets/sheet1.xml"},
  {relation:"https://other.invalid/sheet.xml"}, {targetMode:"External"}, {tag:'state="hidden"'},
  {tag:'state="visible" state="hidden"'}, {extra:'<Relationship Id="rId9" Target="worksheets/sheet1.xml"/>'},
])("同名、隐藏、重复关联和外部目标不能回退到第一张表 %j", opts => {
  expect(()=>readPublicationSheet(publicationWorkbook(opts),opts.name ?? "商品 & 新品")).toThrow();
});

describe("WorkBuddy 本机 CSV 商品表", () => {
  function csv(data: string | Buffer) {
    const { dir } = workbook();
    const file = join(dir, "本机私有商品.CSV");
    writeFileSync(file, data);
    return file;
  }
  it("保留带 BOM、空行和跨行私注后的实际起始行，编号按文本处理，检查不联网", () => {
    const file = csv('\uFEFF\r\nSKU,商品名,单价,库存,成本,供货备注\r\n\r\n' +
      '00023,"红色, ""小号""",20.50,,18,"私有\r\n记录"\r\n' +
      '00024,白色,17,0,15,内部\r\n00023,重复,8,3,7,私有');
    const network=vi.spyOn(globalThis,"fetch");
    try {
      const sheet=readSelectedWorkbook(file);
      expect(sheet).toEqual({fields:["sku","title","price","stock"],ignored:2,
        numbers:[4,6,7],rows:[["00023",'红色, "小号"',"20.50",""],["00024","白色","17","0"],["00023","重复","8","3"]]});
      const report=checkSelectedWorkbook(file);
      expect(report).toMatchObject({status:"invalid",uploaded:false,local_only:true,store_checked:false,
        rows:[{row:4,stock:"unspecified"},{row:6,stock:"zero"},{row:7,stock:"positive"}]});
      expect(JSON.stringify(report)).not.toMatch(/红色|本机私有|00023|私有|20\.50|内部/);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });
  it("只发送映射字段及原行号，授权等待时换文件则完全停止",async()=>{
    const file=csv('商品名,单价,内部底价\n\n工具,10.00,7.53\n');
    const callTool=vi.fn(async()=>({isError:false,text:"",structuredContent:{
      status:"succeeded",saved:true,published:1,rows:[{row:3,status:"succeeded"}]}}));
    const store={
      ensureToken:async()=>({scope:["merchant:read","merchant:excel-publish"]}),
      clientFor:async()=>({listTools:async()=>[{name:"kiwi_merchant_publish_excel"}],callTool}),
    };
    expect(await publishSelectedWorkbook(file,false,store)).toMatchObject({status:"succeeded",ignored_columns:1});
    expect(callTool).toHaveBeenCalledExactlyOnceWith("kiwi_merchant_publish_excel",{
      sheet:{fields:["title","price"],numbers:[3],rows:[["工具","10.00"]],ignored:1},update_existing:false});
    const replaced=await publishSelectedWorkbook(file,false,{...store,verifyExcelDestination:async()=>{
      writeFileSync(file,"商品名,单价\n换表,2\n");
      return true;
    }});
    expect(replaced).toEqual({status:"blocked",code:"FILE_CHANGED"});
    expect(callTool).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["CSV_ENCODING",Buffer.from([0xff,0xfe,0x12,0x00])],
    ["CSV_ENCODING","商品名,单价\n茶\u0000,18"],
    ["INVALID_CSV",'商品名,单价\n"坏,5'],
    ["DUPLICATE_COLUMN","商品名,单价,price\n水,1,3"],
    ["CSV_COLUMN_COUNT","商品名,单价,成本\n茶,1,200,5"],
    ["CSV_COLUMN_COUNT","商品名,单价,成本\n茶,15"],
    ["FORMULA","商品名,单价\n=1+1,20"],
    ["FORMULA","商品名,单价\n茶,＝1+2"],
    ["INVALID_CSV_CELL",'商品名,单价\n"茶\n具",20'],
    ["LIMIT_COLUMNS","商品名,单价"+",成本".repeat(63)+"\n茶,20"],
    ["LIMIT_ROWS","商品名,单价\n"+"茶,20\n".repeat(101)],
    ["LIMIT_BYTES",Buffer.alloc(4*1024*1024+1)],
  ] as const)("异常商品表不派发 %s", async (code,data)=>{
    const file=csv(data);
    expect(checkSelectedWorkbook(file)).toMatchObject({status:"invalid",local_only:true,code});
    const clientFor=vi.fn();
    expect(await publishSelectedWorkbook(file,true,{
      ensureToken:async()=>({scope:["merchant:read","merchant:excel-publish"]}),clientFor,
    })).toMatchObject({status:"invalid",code});
    expect(clientFor).not.toHaveBeenCalled();
  });
  it("CSV 无工作表，避免错误回退到其他表格或软链接", () => {
    const file=csv("商品名,单价\n示例,1");
    expect(checkSelectedWorkbook(file,"商品")).toMatchObject({status:"invalid",code:"CSV_NO_WORKSHEET"});
    symlinkSync(file,file+".csv");
    expect(checkSelectedWorkbook(file+".csv")).toMatchObject({status:"invalid",code:"CHECK_FILE"});
  });
});
