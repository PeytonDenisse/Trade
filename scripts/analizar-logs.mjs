import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
const {values,positionals}=parseArgs({allowPositionals:true,options:{file:{type:'string',default:'logs/app.log'},ms:{type:'string',default:'1000'}}});
const [command='resumen',requestId]=positionals;
if(!['resumen','errores','lentos','trazar','logins'].includes(command)||command==='trazar'&&!requestId){console.error('Uso: npm run logs:analizar -- resumen|errores|lentos|logins|trazar <requestId> [--file logs/app.log] [--ms 1000]');process.exit(1)}
if(!Number.isFinite(Number(values.ms))||Number(values.ms)<0)throw Error('--ms debe ser un número positivo o cero.');
const levels={},endpoints={},events={};let total=0,invalid=0;
try{
 for await(const line of createInterface({input:createReadStream(values.file,{encoding:'utf8'}),crlfDelay:Infinity})){
  let event;try{event=JSON.parse(line)}catch{if(line.trim())invalid++;continue}
  if(!event||!event.time||!event.level||!event.msg)continue;
  total++;levels[event.level]=(levels[event.level]??0)+1;events[event.msg]=(events[event.msg]??0)+1;
  if(event.msg==='request completado'){
   const key=event.method+' '+event.path;const item=endpoints[key]??={total:0,ok:0,'4xx':0,'5xx':0};item.total++;item[event.status>=500?'5xx':event.status>=400?'4xx':'ok']++;
  }
  const selected=command==='errores'?event.level==='error':command==='lentos'?event.msg==='request completado'&&event.duracion_ms>Number(values.ms):command==='trazar'?event.requestId===requestId||event.previousRequestId===requestId:command==='logins'?event.msg==='login fallido':false;
  if(selected)console.log(JSON.stringify(event));
 }
 if(command==='resumen')console.log(JSON.stringify({eventos:total,niveles:levels,endpoints,eventosPorMensaje:events,lineasInvalidas:invalid},null,2));
}catch(error){console.error(error.code==='ENOENT'?`No existe ${values.file}. Ejecuta npm run dev:logs o npm run logs:carga primero.`:error.message);process.exitCode=1}
