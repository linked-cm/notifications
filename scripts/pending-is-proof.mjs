/** Old queue proof runners are retired. No supplied opt-in can execute them. */
const mode=process.argv[2];
if(!['graph','runtime','channels'].includes(mode))throw new Error('Unknown notification proof mode');
const message=`Supported ${mode} proof is pending sessions IS-S2 real private-store/process acceptance. Legacy queue proofs are retired. Unit/preflight results are not proof evidence.`;
if(process.argv.includes('--help'))console.log(message);
else {console.error('NOT IMPLEMENTED: '+message);process.exitCode=1;}
