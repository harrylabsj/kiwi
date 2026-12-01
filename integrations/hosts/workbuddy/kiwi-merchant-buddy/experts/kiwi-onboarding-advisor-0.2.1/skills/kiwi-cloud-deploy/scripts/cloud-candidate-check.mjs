import { preflight } from './preflight.mjs';

export async function checkCloudCandidate(options) {
  if (!options.pythonBinary) throw new Error('REQUIRED_GATE_MISSING');
  const checked = await preflight({...options, name:'@harrylabsj/kiwi-merchant-cloud'});
  if (!checked.treeInspection) throw new Error('PREFLIGHT_INVALID');
  const {name, version, integrity} = checked.lock;
  return {name, version, integrity, npmVersion:checked.npmVersion, sourceCommit:checked.sourceCommit,
    tree:checked.treeInspection, transactionLocked:true, sessionDirectory:checked.directory,
    executionAuthorized:checked.executionAuthorized};
}
