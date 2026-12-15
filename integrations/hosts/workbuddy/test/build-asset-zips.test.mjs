import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const here=resolve(fileURLToPath(new URL('..',import.meta.url)));
const repo=resolve(here,'../../..');
const script=join(here,'build-asset-zips.mjs');
const run=out=>spawnSync(process.execPath,[script,'--out-dir',out],{cwd:repo,encoding:'utf8'});

test('builds separate asset ZIPs and an inspectable status report',()=>{
  const temp=mkdtempSync(join(tmpdir(),'kiwi-workbuddy-assets-test-'));
  try{
    const out=join(temp,'packages');const result=run(out);
    assert.equal(result.status,0,`${result.stdout}\n${result.stderr}`);
    const report=JSON.parse(readFileSync(join(out,'BUILD-REPORT.json'),'utf8'));
    assert.ok(report.status_counts.built>0);
    assert.ok(report.status_counts.candidate>0);
    assert.ok(Array.isArray(report.held_items));
    assert.ok(report.held_items.length>0);
    assert.equal(report.status_counts.hold,report.assets.filter(asset=>asset.status==='HOLD').length);
    const shopping=report.assets.find(asset=>asset.id==='oe_37aed7f0a679e6d4'&&asset.version==='1.1.0');
    assert.equal(shopping?.name,'Kiwi购物智能体');
    assert.equal(shopping?.status,'CANDIDATE_PACKAGE_BUILT');
    assert.equal(report.assets.some(asset=>asset.name==='Kiwi购物智能体'&&asset.status==='HOLD'),false);
    const sidecar=JSON.parse(readFileSync(join(out,'oe_37aed7f0a679e6d4-v1.1.0.zip.manifest.json'),'utf8'));
    assert.match(sidecar.source.mapping,/uploaded ZIP hash unknown/);
    const onboarding=report.assets.find(asset=>asset.id==='oe_eee5ab6349f00203'&&asset.version==='0.1.6');
    assert.equal(onboarding?.status,'CANDIDATE_PACKAGE_BUILT');
    const onboardingSidecar=JSON.parse(readFileSync(join(out,'oe_eee5ab6349f00203-v0.1.6.zip.manifest.json'),'utf8'));
    const onboardingFiles=onboardingSidecar.package.files.map(file=>file.path);
    assert.ok(onboardingFiles.includes('kiwi-onboarding-advisor/skills/kiwi-cloud-deploy/first-publish/index.js'));
    assert.ok(onboardingFiles.includes('kiwi-onboarding-advisor/skills/kiwi-cloud-deploy/first-publish/package.json'));
    assert.ok(onboardingFiles.includes('kiwi-onboarding-advisor/skills/kiwi-cloud-deploy/first-publish/README.md'));
    const immutableSidecar=JSON.parse(readFileSync(join(out,'oe_eee5ab6349f00203-v0.1.5.zip.manifest.json'),'utf8'));
    assert.equal(immutableSidecar.package.files.some(file=>file.path.includes('/first-publish/')),false);
    const onboarding019=report.assets.find(asset=>asset.id==='oe_eee5ab6349f00203'&&asset.version==='0.1.9');
    assert.equal(onboarding019?.status,'CANDIDATE_PACKAGE_BUILT');
    const onboarding019Sidecar=JSON.parse(readFileSync(join(out,'oe_eee5ab6349f00203-v0.1.9.zip.manifest.json'),'utf8'));
    const onboarding019Files=onboarding019Sidecar.package.files.map(file=>file.path);
    assert.ok(onboarding019Files.includes('kiwi-onboarding-advisor/skills/kiwi-cloud-deploy/references/publish-params.json'));
    assert.ok(onboarding019Files.includes('kiwi-onboarding-advisor/skills/kiwi-cloud-deploy/scripts/discover-target.mjs'));
    assert.equal(onboarding019Files.some(file=>file.includes('__pycache__')),false);
    const cloudDeploySnapshot=report.assets.find(asset=>asset.id==='os_1ea25f81ce98fea3'&&asset.status==='HOLD');
    assert.ok(cloudDeploySnapshot,'活动源 0.2.6 必须被标记为 HOLD');
    assert.match(cloudDeploySnapshot?.reason??'',/0\.2\.6/);
    const cloudDeployPublished=report.assets.find(asset=>asset.id==='os_1ea25f81ce98fea3'&&asset.version==='0.3.2');
    assert.equal(cloudDeployPublished?.status,'CANDIDATE_PACKAGE_BUILT');
    const names=readdirSync(out);
    const zips=names.filter(name=>name.endsWith('.zip'));
    assert.equal(zips.length,report.status_counts.built+report.status_counts.candidate);
    const productImport='os_32c612d72d2c3bcd';
    const next=report.assets.find(asset=>asset.id===productImport&&asset.version==='0.3.3');
    assert.equal(next?.status,'CANDIDATE_PACKAGE_BUILT');
    assert.equal(next.platform_state,'Local candidate only. Not submitted to WorkBuddy.');
    const rejected=report.assets.find(asset=>asset.id==='oe_eee5ab6349f00203'&&asset.version==='0.2.4');
    assert.equal(rejected?.status,'HOLD');
    assert.match(rejected.reason,/kiwi-cloud-deploy/);
    assert.ok(!names.some(name=>name.startsWith('oe_eee5ab6349f00203-v0.2.4.zip')));
    for (const [id, version] of [['oe_a2d0c6cc725719bd','0.1.7'], [productImport,'0.3.1'], [productImport,'0.3.2'], [productImport,'0.3.3']]) {
      const target=join(temp,id+'-'+version);
      const unpack=spawnSync('unzip',['-q',join(out,id+'-v'+version+'.zip'),'-d',target]);
      assert.equal(unpack.status,0);
      const plugin=id==='oe_eee5ab6349f00203'?'kiwi-onboarding-advisor':id==='oe_a2d0c6cc725719bd'?'kiwi-catalog-assistant':'';
      const helper=join(target,plugin,plugin?'skills':'','kiwi-product-import','scripts','first-product.mjs');
      const quantity=version==='0.3.3'?12:undefined;
      const offer=spawnSync(process.execPath,[helper],{encoding:'utf8',input:JSON.stringify({title:'中性笔',unit:'支',price:'2.50',category:'文具',quantity})});
      assert.equal(offer.status,0,offer.stderr);
      const draft=JSON.parse(offer.stdout);
      assert.equal(draft.published,false);
      assert.equal(draft.quantity,quantity);
      assert.match(draft.reply,quantity===12?/30\.00 元/:/250\.00 元/);
      if (plugin) assert.match(readFileSync(join(helper,'../../SKILL.md'),'utf8'),/^version: 0\.3\.1$/m);
      assert.equal(draft.paste,'商品名\t单价\t单位\t类目\n中性笔\t2.50\t支\t文具');
    }
    const gatewayId='oc_0053ad85c92a6587';
    const gatewayMeta=JSON.parse(readFileSync(join(here,'kiwi-merchant-gateway-connector/connector-meta.json'),'utf8'));
    const gateway=join(out,gatewayId+'-v'+gatewayMeta.version+'.zip');
    const entry=report.assets.find(asset=>asset.id===gatewayId && asset.version===gatewayMeta.version);
    assert.equal(entry?.status,'CANDIDATE_PACKAGE_BUILT');
    const readGatewayJson=file=>{
      const entry=spawnSync('unzip',['-p',gateway,file],{encoding:'utf8'});
      assert.equal(entry.status,0,entry.stderr);
      return JSON.parse(entry.stdout);
    };
    const meta=readGatewayJson('connector-meta.json');
    const mcp=readGatewayJson('mcp.json');
    assert.equal(meta.source,'kiwi-merchant');
    assert.deepEqual(meta, gatewayMeta);
    assert.doesNotMatch(JSON.stringify(mcp.tools), /工作台|workbench/i);
    assert.equal(meta.auth_mode,'server-side');
    assert.deepEqual(meta.server_auth,{
      auth_type:'mcp_oauth',
      data:{mcp_oauth:{server_url:mcp.mcpServers[meta.source].url,scopes:'catalog:read catalog:write'}}
    });
    assert.equal(mcp.tools.length,8);
    const quoteDir=join(temp,'quote-018');
    const quoteArchive=join(out,'oe_a2d0c6cc725719bd-v0.1.8.zip');
    const extracted=spawnSync('unzip',['-q',quoteArchive,'-d',quoteDir],{encoding:'utf8'});
    assert.equal(extracted.status,0,extracted.stderr);
    const quoteSkills=join(quoteDir,'kiwi-catalog-assistant','skills');
    assert.deepEqual(readdirSync(quoteSkills),['kiwi-quote-check']);
    // Match SKILL.md exactly. The host starts the helper from the extracted skill directory.
    const quote=spawnSync(process.execPath,['scripts/check.mjs'],{
      cwd:join(quoteSkills,'kiwi-quote-check'),
      encoding:'utf8',input:JSON.stringify({qty:10,price:'23.00',tiers:[{min:10,price:'19.99'}],ship:'5'})
    });
    assert.equal(quote.status,0,quote.stderr);
    assert.deepEqual(JSON.parse(quote.stdout),{
      draft:true,matched:10,unitPrice:'19.99',goods:'199.90',total:'204.90',checks:['库存待核实','有效期待核实']
    });
    // An installed skill may be reached via a symlink even when the host passes an absolute path.
    const candidate=join(temp,'quote-019');
    const unpack=spawnSync('unzip',['-q',join(out,'oe_a2d0c6cc725719bd-v0.1.9.zip'),'-d',candidate],{encoding:'utf8'});
    assert.equal(unpack.status,0,unpack.stderr);
    const linked=join(temp,'installed quote');
    symlinkSync(join(candidate,'kiwi-catalog-assistant','skills','kiwi-quote-check'),linked,'junction');
    const runQuote=input=>spawnSync(process.execPath,[join(linked,'scripts','check.mjs')],{
      cwd:temp,encoding:'utf8',input,timeout:5000
    });
    const valid=runQuote(JSON.stringify({qty:10,price:'23.00',tiers:[{min:10,price:'19.99'}],ship:'5'}));
    assert.equal(valid.status,0,valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout),JSON.parse(quote.stdout));
    const invalid=runQuote('{');
    assert.equal(invalid.status,1);
    assert.equal(invalid.stdout,'');
    assert.match(invalid.stderr,/输入不是有效 JSON/);
    assert.ok(names.includes('BUILD-REPORT.json'));
    assert.ok(!names.some(name=>name==='all-assets.zip'));
  }finally{rmSync(temp,{recursive:true,force:true});}
});

test('refuses an existing output directory without overwriting it',()=>{
  const temp=mkdtempSync(join(tmpdir(),'kiwi-workbuddy-assets-existing-'));
  try{
    const out=join(temp,'packages');mkdirSync(out);writeFileSync(join(out,'keep.txt'),'preserve');
    const result=run(out);
    assert.notEqual(result.status,0);
    assert.deepEqual(readdirSync(out),['keep.txt']);
    assert.equal(readFileSync(join(out,'keep.txt'),'utf8'),'preserve');
  }finally{rmSync(temp,{recursive:true,force:true});}
});

test('rejects an output directory inside the repository before creating it',()=>{
  const out=join(repo,'.workbuddy-asset-zips-path-boundary-test');
  assert.equal(existsSync(out),false);
  const result=run(out);
  assert.notEqual(result.status,0);
  assert.equal(existsSync(out),false);
});

test('rejects an external-looking output path whose parent symlink resolves into the repository',()=>{
  const temp=mkdtempSync(join(tmpdir(),'kiwi-workbuddy-assets-symlink-'));
  const target=join(repo,'.workbuddy-asset-zips-symlink-boundary-test');
  try{
    assert.equal(existsSync(target),false);
    symlinkSync(repo,join(temp,'repo-link'));
    const result=run(join(temp,'repo-link','new-output'));
    assert.notEqual(result.status,0);
    assert.equal(existsSync(target),false);
  }finally{rmSync(temp,{recursive:true,force:true});}
});
