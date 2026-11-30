import puppeteer from '@cloudflare/puppeteer';
import {withDb,type DbEnv} from '../db/mongo';
import {processProviderReview} from '../lib/provider-review-jobs';
import {readIneInBrowser} from '../lib/ine-browser-runner';
import {createLogger,log,runWithLogContext} from '../lib/logger';
type Env=DbEnv&{BROWSER:Fetcher;TRADE_APP_ORIGIN:string;LOG_LEVEL?:string};
export default {
 fetch(){return new Response('Not found',{status:404})},
 async queue(batch:MessageBatch<unknown>,env:Env){
  for(const message of batch.messages){
   await runWithLogContext({requestId:crypto.randomUUID(),logger:createLogger({level:env.LOG_LEVEL})},async()=>{
   const started=performance.now();let jobId:string|undefined;
   try{
    const body=message.body as {job?:unknown}|null;
    if(typeof body?.job!=='string'||!(/^[a-f0-9]{64}$/).test(body.job)){log.warn('mensaje de revisión rechazado',{code:'INVALID_JOB_MESSAGE'});message.ack();return}
    jobId=body.job;
    log.info('revisión en segundo plano iniciada',{jobId,attempt:message.attempts});
    const result=await withDb(env,db=>processProviderReview(db,body.job as string,
     file=>readIneInBrowser(()=>puppeteer.launch(env.BROWSER),env.TRADE_APP_ORIGIN,file)));
    if(result.state==='retry'||result.state==='busy')message.retry({delaySeconds:result.state==='busy'?160:30});else message.ack();
    log[result.state==='retry'||result.state==='busy'?'warn':'info']('mensaje de revisión procesado',{jobId,state:result.state,duracion_ms:Math.round(performance.now()-started),retryScheduled:result.state==='retry'||result.state==='busy'});
   }catch(error){log.error('mensaje de revisión fallido',{jobId,code:'REVIEW_JOB_FAILED',error,duracion_ms:Math.round(performance.now()-started)});message.retry({delaySeconds:30})}
   });
  }
 },
} satisfies ExportedHandler<Env>;
