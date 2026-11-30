import {log,requestId,logPath} from './logger';
import {safeErrorType,safePagePath,safeAsset} from './browser-log-fields';

// Per-request limit, enforced before reading the JSON body (also without Content-Length).
export async function clientLogReport(req:Request){
 if(req.method!=='POST')return Response.json({error:'Método no permitido.'},{status:405});
 if(req.headers.get('origin')!==new URL(req.url).origin)return Response.json({error:'Origen no permitido.'},{status:403});
 if(!req.headers.get('content-type')?.startsWith('application/json'))return Response.json({error:'Datos inválidos.'},{status:400});
 const reader=req.body?.getReader();let size=0,text='';const decoder=new TextDecoder();
 if(!reader)return Response.json({error:'Datos inválidos.'},{status:400});
 try{
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>8192){await reader.cancel();return Response.json({error:'Reporte demasiado grande.'},{status:413})}text+=decoder.decode(value,{stream:true})}
  text+=decoder.decode();
  const body=JSON.parse(text);
  if(!Array.isArray(body?.reports)||body.reports.length<1||body.reports.length>10)throw Error();
  for(const item of body.reports){
   if(!item||!['error','unhandledrejection'].includes(item.kind))throw Error();
  }
  for(const item of body.reports){
   // Browser messages/stacks can include passwords, form values and INE data.
   // Keep only an allowlist of diagnostic fields, with no arbitrary free text.
   log.warn('error del navegador',{source:'browser',kind:item.kind,
    code:'BROWSER_ERROR',errorType:safeErrorType(item.errorType),asset:safeAsset(item.asset),page:safePagePath(item.page),
    previousRequestId:typeof item.previousRequestId==='string'&&requestId(item.previousRequestId)===item.previousRequestId?item.previousRequestId:undefined,
    path:typeof item.path==='string'?logPath(item.path.slice(0,200)):'/',
    line:Number.isSafeInteger(item.line)&&item.line>0?item.line:undefined,
    column:Number.isSafeInteger(item.column)&&item.column>0?item.column:undefined});
  }
  return Response.json({ok:true},{status:202});
 }catch{return Response.json({error:'Datos inválidos.'},{status:400})}
 finally{reader.releaseLock()}
}
