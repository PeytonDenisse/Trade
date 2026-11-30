// Real API handler, temporary MongoDB. Never reads .env or touches Atlas.
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {MongoClient} from 'mongodb';
import {compileTestApi} from './compile-test-api.mjs';
import {appendLog} from './log-file.mjs';
compileTestApi();
const {handle}=await import('../.test-output/lib/api.mjs');
const {ensureCollections}=await import('../.test-output/db/collections.mjs');
const server=await MongoMemoryReplSet.create({replSet:{count:1}});
let client;
const original=console.log;
try{
 client=await MongoClient.connect(server.getUri());const db=client.db('trade-logs-demo');await ensureCollections(db);
 console.log=line=>{try{const event=JSON.parse(line);if(event.service==='trade')appendLog(line)}catch{}original(line)};
 const env={MONGO:db,LOG_LEVEL:'debug'};let cookie='';
 async function call(path,data,requestId){
  const response=await handle(new Request('https://trade.test/api/'+path,{method:data===undefined?'GET':'POST',headers:{cookie,'content-type':'application/json','x-request-id':requestId},body:data===undefined?undefined:JSON.stringify(data)}),env);
  if(response.headers.get('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
  await response.text();return response;
 }
 await call('register',{name:'Prueba Logs',email:'logs@example.test',password:'Ficticia-para-prueba-42'},'soporte-registro-001');
 await call('logout',{},'soporte-salida-001');
 for(let i=1;i<=4;i++)await call('login',{email:'logs@example.test',password:'Incorrecta-42'},'soporte-login-'+i);
 await call('login',{email:'logs@example.test',password:'Ficticia-para-prueba-42'},'soporte-acceso-001');
 await call('requests',{trade:'Plomería',description:'Demostración local de logs',date:new Date().toISOString().slice(0,10)},'soporte-solicitud-001');
 await call('requests',{trade:'No existe'},'soporte-validacion-001');
 await call('admin/summary',undefined,'soporte-permiso-001');
 await handle(new Request('https://trade.test/api/log-cliente',{method:'POST',headers:{origin:'https://trade.test','content-type':'application/json','x-request-id':'soporte-navegador-001'},body:JSON.stringify({reports:[{kind:'error',previousRequestId:'soporte-solicitud-001',line:20}]})}),{SLOW_MS:'0'});
 await handle(new Request('https://trade.test/api/me',{headers:{'x-request-id':'soporte-interno-001'}}),{});
}finally{console.log=original;await client?.close();await server.stop()}
console.error('Tráfico local terminado. Consulta: npm run logs:analizar -- trazar soporte-solicitud-001');
