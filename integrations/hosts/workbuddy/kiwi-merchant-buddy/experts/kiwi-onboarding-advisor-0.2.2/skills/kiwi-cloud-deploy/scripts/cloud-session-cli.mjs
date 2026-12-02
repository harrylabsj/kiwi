import { isAbsolute } from 'node:path';
import { checkCloudCandidate } from './cloud-candidate-check.mjs';
import { resumeCloudSession, verifyCloudSession } from './cloud-session.mjs';
import { lockFromPin } from './latest-resolver.mjs';

const actions = ['stage', 'verify', 'resume'];
const keys = ['--parent', '--session', '--node', '--npm', '--python', '--previous', '--version', '--integrity'];

function parse([action, ...args]) {
  if (!actions.includes(action) || args.length % 2) throw new Error('ARGUMENT_INVALID');
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!keys.includes(key) || Object.hasOwn(values, key)) throw new Error('ARGUMENT_INVALID');
    values[key] = args[i + 1];
  }
  const stage = action === 'stage';
  const location = values[stage ? '--parent' : '--session'];
  if (Object.hasOwn(values, stage ? '--session' : '--parent')) throw new Error('ARGUMENT_INVALID');
  if (![location, values['--node'], values['--python']].every(p => p && isAbsolute(p)) ||
      (values['--npm'] !== undefined && !isAbsolute(values['--npm']))) throw new Error('ABSOLUTE_PATH_REQUIRED');
  let pin;
  if (Object.hasOwn(values, '--version') || Object.hasOwn(values, '--integrity')) {
    if (!values['--version'] || !values['--integrity']) throw new Error('CANDIDATE_PIN_REQUIRED');
    pin = {version:values['--version'], integrity:values['--integrity']};
    lockFromPin('@harrylabsj/kiwi-merchant-cloud', pin);
  }
  const previous = values['--previous'];
  if ((stage || pin) && !previous) throw new Error('PREVIOUS_VERSION_REQUIRED');
  if (!stage && !pin && previous !== undefined) throw new Error('ARGUMENT_INVALID');
  if (previous && previous !== 'initial' && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(previous)) {
    throw new Error('VERSION_INVALID');
  }
  return {action, location, options:{pin, previousVersion:stage && previous === 'initial' ? undefined : previous,
    nodeBinary:values['--node'], npmBinary:values['--npm'], pythonBinary:values['--python'], authorized:true}};
}

try {
  const {action, location, options} = parse(process.argv.slice(2));
  const result = action === 'stage'
    ? await checkCloudCandidate({...options, stagingParent:location})
    : await (action === 'resume' ? resumeCloudSession : verifyCloudSession)({...options, sessionDirectory:location});
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  const code = /^[A-Z_]{3,80}$/.test(error?.message ?? '') ? error.message : 'CLOUD_PREFLIGHT_FAILED';
  process.stderr.write(`HOLD: ${code}\n`);
  if (error.sessionDirectory) process.stderr.write(JSON.stringify({sessionDirectory:error.sessionDirectory}) + '\n');
  process.exitCode = 1;
}
