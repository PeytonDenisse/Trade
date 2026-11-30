import {AsyncLocalStorage} from 'node:async_hooks';

export const LEVELS={debug:10,info:20,warn:30,error:40} as const;
export type LogLevel=keyof typeof LEVELS;
type Fields=Record<string,unknown>;
export type LogContext={requestId:string;method?:string;path?:string;userId?:string;role?:string;logger?:Logger};
const context=new AsyncLocalStorage<LogContext>();
export const runWithLogContext=<T>(value:LogContext,run:()=>T)=>context.run(value,run);
export const logContext=()=>context.getStore();
const sensitive=/pass(word)?|token|authorization|secret|tarjeta|card|cvv|api[-_]?key|cookie|hash|salt|email|correo|phone|telefono|teléfono|curp|identity|document|domicilio|address|location|nombres|apellido|fechaNacimiento/i;

// Redaction is a fallback. Callers select IDs and codes, never bodies or headers.
function clean(value:unknown,seen:WeakSet<object>,depth=0):unknown{
 if(typeof value==='string')return value.slice(0,4000)
  .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi,'[REDACTADO]')
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,'[REDACTADO]')
  .replace(/\bBearer\s+\S+/gi,'Bearer [REDACTADO]')
  .replace(/\b(password|token|secret|api[_-]?key)\s*[=:]\s*\S+/gi,'$1=[REDACTADO]');
 if(typeof value==='bigint')return value.toString();
 if(value===null||typeof value!=='object')return typeof value==='function'?'[función]':value;
 if(depth>8)return '[profundidad máxima]';
 if(seen.has(value))return '[circular]';
 seen.add(value);
 try{
  if(value instanceof Error)return clean({name:value.name,message:value.message,stack:value.stack,code:(value as Error&{code?:unknown}).code},seen,depth+1);
  if(Array.isArray(value))return value.slice(0,50).map(v=>clean(v,seen,depth+1));
  return Object.fromEntries(Object.keys(value).slice(0,50).map(key=>[key,sensitive.test(key)?'[REDACTADO]':clean((value as Fields)[key],seen,depth+1)]));
 }finally{seen.delete(value)}
}

export function createLogger({service='trade',level='info',write=(line:string)=>console.log(line)}:{service?:string;level?:string;write?:(line:string)=>void}={}){
 const minimum=LEVELS[level as LogLevel]??LEVELS.info;
 function emit(level:LogLevel,msg:string,fields:Fields={}){
  if(LEVELS[level]<minimum)return;
  try{
   const ctx=context.getStore();
   const data=clean(fields,new WeakSet()) as Fields;
   // Reserved fields and correlation cannot be overwritten by event data.
   for(const key of ['time','level','service','msg','requestId'])delete data[key];
   write(JSON.stringify({time:new Date().toISOString(),level,service,msg,...data,
    ...(ctx?{requestId:ctx.requestId,...(ctx.method?{method:ctx.method,path:ctx.path}:{}),...(ctx.userId?{userId:ctx.userId,role:ctx.role}:{})}:{})}));
  }catch{/* Observability must never make an operation fail. */}
 }
 return {debug:(m:string,f?:Fields)=>emit('debug',m,f),info:(m:string,f?:Fields)=>emit('info',m,f),warn:(m:string,f?:Fields)=>emit('warn',m,f),error:(m:string,f?:Fields)=>emit('error',m,f)};
}
export type Logger=ReturnType<typeof createLogger>;
const fallback=createLogger();
export const log:Logger=Object.fromEntries(Object.keys(LEVELS).map(level=>[level,(msg:string,fields?:Fields)=>(context.getStore()?.logger??fallback)[level as LogLevel](msg,fields)])) as Logger;

export function requestId(value:string|null){return value&&/^[A-Za-z0-9_-]{1,80}$/.test(value)?value:crypto.randomUUID()}
// No query strings or user-controlled path values in logs.
export function logPath(path:string){
 const parts=path.split('/');
 if(parts[2]==='reset'&&parts.length>3)return '/api/reset/:id';
 if(['files','providers','requests'].includes(parts[2])&&parts.length>3)return parts.slice(0,3).join('/')+'/:id';
 if(parts[2]==='admin'&&parts[3]==='people')return '/api/admin/people/:id';
 return /^\/api\/[a-z-]+(?:\/[a-z-]+)?$/.test(path)?path:'/api/:ruta';
}
