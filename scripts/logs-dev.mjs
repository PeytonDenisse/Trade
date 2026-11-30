import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {appendLog} from './log-file.mjs';
import {formatPrettyLog} from './pretty-log.mjs';
const pretty=process.argv.includes('--pretty');
const child=spawn(process.execPath,['scripts/run-framework.mjs','dev'],{env:process.env,stdio:['inherit','pipe','inherit']});
let warned=false;
createInterface({input:child.stdout}).on('line',line=>{
 // Wrangler may prefix console output. Keep the JSON event only in the file.
 const plain=line.replace(/\x1b\[[0-9;]*m/g,'');
 const start=plain.indexOf('{');let entry;
 try{entry=JSON.parse(plain.slice(start))}catch{}
 if(entry?.service==='trade'&&entry.time&&entry.level){
  try{appendLog(JSON.stringify(entry))}catch(error){if(!warned){warned=true;console.error('No se pudo guardar logs/app.log:',error.code)}}
  if(pretty)console.log(formatPrettyLog(entry,{color:Boolean(process.stdout.isTTY)&&!process.env.NO_COLOR}));else console.log(JSON.stringify(entry));
 }else console.log(line);
});
child.on('error',error=>{console.error(error.message);process.exitCode=1});
child.on('exit',code=>{process.exitCode=code??1});
process.on('SIGINT',()=>child.kill('SIGINT'));
process.on('SIGTERM',()=>child.kill('SIGTERM'));
