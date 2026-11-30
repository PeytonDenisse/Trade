import {safeErrorType,safePagePath,safeAsset} from './browser-log-fields';
let previousRequestId:string|undefined;
export function rememberRequestId(response:Response){
 const value=response.headers.get('x-request-id');
 if(value&&/^[A-Za-z0-9_-]{1,80}$/.test(value))previousRequestId=value;
}

export function installBrowserLogs(target:Window=window){
 let sent=0;
 const report=(kind:'error'|'unhandledrejection',error:unknown,line?:number,column?:number,filename?:string)=>{
  if(sent>=10)return;sent++;
  let errorType='UnknownError',asset: string|undefined;
  try{errorType=safeErrorType((error as Error)?.name)}catch{}
  try{if(filename)asset=safeAsset(new URL(filename,target.location?.origin).pathname.split('/').at(-1))}catch{}
  // Never forward exception messages or form contents. Rejections may contain PII.
  void fetch('/api/log-cliente',{method:'POST',credentials:'same-origin',keepalive:true,
   headers:{'Content-Type':'application/json'},body:JSON.stringify({reports:[{kind,errorType,asset,page:safePagePath(target.location?.pathname),previousRequestId,line,column}]})}).catch(()=>{});
 };
 const onError=(event:ErrorEvent)=>report('error',event.error,event.lineno,event.colno,event.filename);
 const onRejection=(event:PromiseRejectionEvent)=>report('unhandledrejection',event.reason);
 target.addEventListener('error',onError);
 target.addEventListener('unhandledrejection',onRejection);
 return ()=>{target.removeEventListener('error',onError);target.removeEventListener('unhandledrejection',onRejection)};
}
