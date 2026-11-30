import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLogger,log,runWithLogContext,requestId,logPath} from '../lib/logger';
import {safePagePath} from '../lib/browser-log-fields';
import {handle} from '../lib/api';
import {installBrowserLogs,rememberRequestId} from '../lib/browser-logs';

test('JSON: fecha UTC, servicio, mensaje estable y cuatro niveles',()=>{
 const lines:string[]=[];const logger=createLogger({level:'debug',write:line=>lines.push(line)});
 for(const level of ['debug','info','warn','error'] as const)logger[level]('evento',{count:1});
 assert.equal(lines.length,4);
 lines.map(line=>JSON.parse(line)).forEach((entry,index)=>{assert.equal(entry.service,'trade');assert.equal(entry.msg,'evento');assert.equal(entry.count,1);assert.match(entry.time,/Z$/);assert.equal(entry.level,['debug','info','warn','error'][index])});
});
test('Nivel mínimo configurable y debug apagado por defecto',()=>{
 const lines:string[]=[];const logger=createLogger({write:line=>lines.push(line)});
 logger.debug('detalle');logger.info('normal');assert.equal(lines.length,1);
 const warning=createLogger({level:'warn',write:line=>lines.push(line)});warning.info('omitido');warning.warn('aviso');assert.equal(lines.length,2);
});
test('Redacta secretos anidados y datos de identificación',()=>{
 const lines:string[]=[];createLogger({write:line=>lines.push(line)}).info('evento',{body:{password:'no-publicar',token:'sesion-privada',identity:{curp:'curp-privada'},email:'privado@example.test',nested:[{apiKey:'clave-privada',cookie:'cookie-privada'}]},count:2});
 for(const value of ['no-publicar','sesion-privada','curp-privada','privado@example.test','clave-privada','cookie-privada'])assert.ok(!lines[0].includes(value));
 assert.equal(JSON.parse(lines[0]).count,2);
});
test('Serializa Error con stack y elimina credenciales de conexión',()=>{
 const lines:string[]=[];createLogger({write:line=>lines.push(line)}).error('fallo',{error:Error('Conexión mongodb+srv://usuario:secreto@host/base')});
 const value=JSON.parse(lines[0]);assert.equal(value.error.name,'Error');assert.ok(value.error.stack);assert.ok(!lines[0].includes('usuario:secreto'));
});
test('Valores circulares y bigint no rompen la petición',()=>{
 const lines:string[]=[];const circular:any={number:BigInt(1)};circular.self=circular;
 createLogger({write:line=>lines.push(line)}).info('evento',{circular});assert.equal(JSON.parse(lines[0]).circular.self,'[circular]');
 const throwing=createLogger({write:()=>{throw Error('disco lleno')}});assert.doesNotThrow(()=>throwing.error('fallo'));
 const getter=Object.defineProperty({},'value',{enumerable:true,get(){throw Error('getter')}});assert.doesNotThrow(()=>throwing.info('objeto',{getter}));
});
test('Contexto aislado a través de await en peticiones concurrentes',async()=>{
 const lines:string[]=[];const logger=createLogger({write:line=>lines.push(line)});
 await Promise.all(['uno','dos'].map(requestId=>runWithLogContext({requestId,logger},async()=>{await new Promise(resolve=>setTimeout(resolve,requestId==='uno'?10:1));log.info('evento',{value:requestId,requestId:'suplantado',level:'fake'})})));
 lines.map(line=>JSON.parse(line)).forEach(line=>{assert.equal(line.requestId,line.value);assert.equal(line.level,'info')});
});
test('requestId admite códigos de soporte y rechaza entradas inseguras',()=>{
 assert.equal(requestId('soporte-trade-001'),'soporte-trade-001');assert.notEqual(requestId('invalido\n'),'invalido\n');assert.equal(requestId('x'.repeat(81)).length,36);
});
test('Fallo interno: error real una vez, 500 sin detalles y cabecera de soporte',async t=>{
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 const response=await handle(new Request('https://trade.test/api/me?password=secreto',{headers:{'x-request-id':'soporte-error-001'}}),{});
 assert.equal(response.status,500);assert.equal(response.headers.get('x-request-id'),'soporte-error-001');const data=await response.json() as any;assert.equal(data.codigoDeSoporte,'soporte-error-001');assert.ok(!data.error.includes('MONGODB'));
 const events=lines.map(line=>JSON.parse(line));assert.equal(events.filter(x=>x.error).length,1);assert.ok(events.every(x=>x.requestId==='soporte-error-001'));assert.ok(!lines.join('').includes('password=secreto'));assert.equal(events.at(-1).status,500);
});
const reportRequest=(reports:unknown,headers:Record<string,string>={})=>new Request('https://trade.test/api/log-cliente',{method:'POST',headers:{origin:'https://trade.test','content-type':'application/json',...headers},body:JSON.stringify({reports})});
test('Errores del navegador: recepción sin DB, contexto anterior y sin texto privado',async t=>{
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 const response=await handle(reportRequest([{kind:'error',previousRequestId:'previo-001',line:10,message:'password=privado',stack:'CURP privada'}]),{});
 assert.equal(response.status,202);const browser=lines.map(line=>JSON.parse(line)).find(x=>x.msg==='error del navegador');assert.equal(browser.previousRequestId,'previo-001');assert.ok(browser.requestId);assert.ok(!lines.join('').includes('privado'));assert.ok(!lines.join('').includes('CURP'));
});
test('Reportes: origen, máximo 10 y límite real del cuerpo sin Content-Length',async t=>{
 t.mock.method(console,'log',()=>{});
 assert.equal((await handle(reportRequest([{kind:'error'}],{origin:'https://otro.test'}),{})).status,403);
 assert.equal((await handle(reportRequest(Array.from({length:11},()=>({kind:'error'}))),{})).status,400);
 assert.equal((await handle(reportRequest([{kind:'error',message:'x'.repeat(9000)}]),{})).status,413);
 assert.equal((await handle(reportRequest([{kind:'inventado'}]),{})).status,400);
});
test('Reportero del navegador: límite de diez, correlación y limpieza de listeners',async t=>{
 const target=new EventTarget();const calls:any[]=[];
 t.mock.method(globalThis,'fetch',async(_url:any,options:any)=>{calls.push(JSON.parse(options.body));return Response.json({ok:true})});
 rememberRequestId(new Response(null,{headers:{'x-request-id':'ultimo-001'}}));
 const cleanup=installBrowserLogs(target as Window);
 for(let i=0;i<12;i++)target.dispatchEvent(new Event('unhandledrejection'));
 assert.equal(calls.length,10);assert.equal(calls[0].reports[0].previousRequestId,'ultimo-001');cleanup();target.dispatchEvent(new Event('error'));assert.equal(calls.length,10);
});
test('Request lento queda visible aunque termine con éxito',async t=>{
 let clock=0;t.mock.method(performance,'now',()=>clock+=1500);
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 const response=await handle(reportRequest([{kind:'error'}]),{SLOW_MS:'0'});
 assert.equal(response.status,202);assert.ok(lines.map(line=>JSON.parse(line)).some(x=>x.msg==='request lento'&&x.status===202));
});
test('Validaciones conservan status 400, MongoDB responde 500 y se correlaciona',async t=>{
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 const req=()=>new Request('https://trade.test/api/login',{method:'POST',body:JSON.stringify({email:'invalido',password:'valor-no-registrado'})});
 const db={collection(){return {findOne:async()=>null}}};
 assert.equal((await handle(req(),{MONGO:db as any})).status,400);
 const broken={collection(){return {findOne:async()=>{throw Object.assign(Error('fallo DB'),{name:'MongoServerError'})}}}};
 const response=await handle(new Request('https://trade.test/api/me',{headers:{cookie:'trade_session=privada'}}),{MONGO:broken as any});assert.equal(response.status,500);
 assert.ok(!lines.join('').includes('valor-no-registrado'));assert.ok(!lines.join('').includes('privada'));
});

test('Contexto completo: método, ruta e identificador acompañan los eventos',async t=>{
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 await handle(reportRequest([{kind:'error'}],{'x-request-id':'contexto-001'}),{LOG_LEVEL:'debug'});
 const events=lines.map(line=>JSON.parse(line));
 assert.ok(events.some(x=>x.msg==='request iniciado'));
 for(const event of events){assert.equal(event.method,'POST');assert.equal(event.path,'/api/log-cliente');assert.equal(event.requestId,'contexto-001');assert.match(event.time,/^\d{4}-\d\d-\d\dT.*Z$/);assert.equal(event.service,'trade')}
});

test('Reportes del navegador conservan diagnóstico permitido y ocultan rutas privadas',async t=>{
 const lines:string[]=[];t.mock.method(console,'log',(line:string)=>lines.push(line));
 const response=await handle(reportRequest([{kind:'error',errorType:'TypeError',asset:'app-123.js',page:'/restablecer/token-privado?email=privado',line:42,column:3,message:'dato-privado'}]),{});
 assert.equal(response.status,202);
 const event=lines.map(line=>JSON.parse(line)).find(x=>x.msg==='error del navegador');
 assert.equal(event.errorType,'TypeError');assert.equal(event.asset,'app-123.js');assert.equal(event.page,'/restablecer/:id');assert.equal(event.line,42);assert.equal(event.column,3);
 assert.ok(!lines.join('').includes('privado'));
 assert.equal(logPath('/api/reset/token-privado'),'/api/reset/:id');
 assert.equal(safePagePath('/admin/personas/id-privado'),'/admin/personas/:id');
});
