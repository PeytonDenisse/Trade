import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {MongoClient} from 'mongodb';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {readFileSync} from 'node:fs';
import {ensureCollections} from '../db/collections';
import {handle} from '../lib/api';
import {price,stars,date} from '../lib/rules';
import {validateIneIdentity,ineIdentityErrors} from '../lib/ine-identity';
import {preparePresentation,presentationIds} from '../lib/presentation-data';
import {serviceLocation,directionsUrl} from '../lib/service-location';
import {identityKeys,INE_ANALYSIS_VERSION} from '../lib/ine-analysis';
import {processProviderReview} from '../lib/provider-review-jobs';
import {drainFileDeletions} from '../lib/file-deletions';
async function fixture(){const server=await MongoMemoryReplSet.create({replSet:{count:1},instanceOpts:[{launchTimeout:30000}]});const client=await MongoClient.connect(server.getUri());const db=client.db('trade-test');await ensureCollections(db);return {db,env:{MONGO:db,MONGODB_FILES:'true'},close:async()=>{await client.close();await server.stop()}}}
const records:any[]=[];
function captureLogs(t:TestContext){
 const events:any[]=[];const original=console.log;
 t.mock.method(console,'log',(line:any)=>{let entry;try{entry=JSON.parse(line)}catch{}if(entry?.service==='trade')events.push(entry);else original(line)});
 return events;
}

async function request(env:any,path:string,data?:any,cookie='',expected=200,extra:any={}){const headers:any={...extra};if(cookie)headers.cookie=cookie;let body:any;if(data instanceof FormData)body=data;else if(data!==undefined){body=JSON.stringify(data);headers['content-type']='application/json'}const r=await handle(new Request('https://trade.test/api/'+path,{method:data===undefined?'GET':'POST',headers,body}),env);const result=await r.json();assert.equal(r.status,expected,`${path}: ${JSON.stringify(result)}`);return {data:result as any,cookie:r.headers.get('set-cookie')?.split(';')[0]||cookie}}
const credentials=(name:string)=>({name,email:name+'@example.test',password:'Test-password-unique-42'});
const png=readFileSync('public/demo-assets/antes.png');
// Structurally valid synthetic data. It is not a real identity or document.
const identity={nombres:'LUIS',apellidoPaterno:'GOMEZ',apellidoMaterno:'LOPEZ',fechaNacimiento:'1990-01-01',sexo:'H',curp:'GOML900101HDFRRN09',calleNumero:'Calle Ficticia 10',colonia:'Centro',codigoPostal:'00100',municipio:'Ciudad de México',estado:'Ciudad de México',vigencia:'2020-2030'};

test('Prueba al enviar: interruptor, cola confiable, fallos, concurrencia y regreso a revisión habitual',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 // Atlas rejects $in on collection names although the temporary server accepts
 // it. Keep this adapter as a regression check for enabling the real feature.
 const listCollections=db.listCollections.bind(db);
 db.listCollections=((filter:any,options:any)=>{if(filter?.name&&typeof filter.name!=='string')throw Error('Atlas only accepts a literal collection name here');return listCollections(filter,options)}) as typeof db.listCollections;
 const messages:{job:string}[]=[],automaticEnv={...env,PROVIDER_REVIEW_QUEUE:{send:async(message:{job:string})=>{messages.push(message)}}};
 const admin=await request(env,'register',credentials('admin-background'));
 const adminId=(await request(env,'me',undefined,admin.cookie)).data.user.id;
 await db.collection('users').updateOne({id:adminId},{$set:{role:'admin'}});
 await request(env,'admin/settings',{providerAutomaticReview:true},admin.cookie,503);
 async function applicant(name:string,curp:string,runtime:any=automaticEnv){
  const session=await request(runtime,'register',credentials(name));const uid=(await request(runtime,'me',undefined,session.cookie)).data.user.id;
  const photo=(await upload(runtime,session.cookie,'photo')).data.id,document=(await upload(runtime,session.cookie,'document')).data.id;
  const declared={...identity,curp};
  await request(runtime,'apply',{trades:['Plomería'],experience:'Prueba',zone:'Zona ficticia',description:'Prueba',photo,document,identity:declared,analysis:{outcome:'approved'},job:{state:'finished'}},session.cookie,201);
  return {session,uid,document,declared,job:messages.at(-1)?.job};
 }
 const manual=await applicant('modo-original','GOML900101HDFRRN09');assert.equal(messages.length,0);
 assert.equal((await db.collection('providers').findOne({id:manual.uid}))?.status,'Pendiente');
 await request(automaticEnv,'admin/settings',{providerAutomaticReview:true},manual.session.cookie,403);
 await request(automaticEnv,'admin/settings',{providerAutomaticReview:true},admin.cookie);
 const clear=await applicant('automatico-claro','GOML900101HDFRRM09');
 assert.deepEqual(Object.keys(messages.at(-1)!),['job']);
 assert.equal((await request(env,'me',undefined,clear.session.cookie)).data.application.automaticReview.state,'queued');
 const proof=(values:any,confidence=96)=>({original:{values,confidence:Object.fromEntries(identityKeys.map(k=>[k,confidence]))},processed:{values,confidence:Object.fromEntries(identityKeys.map(k=>[k,confidence]))},warnings:[]});
 const threeProof=proof(clear.declared,79);
 for(const field of ['nombres','apellidoPaterno','sexo'] as const){threeProof.original.confidence[field]=80;threeProof.processed.confidence[field]=80}
 const accepted=await processProviderReview(db,clear.job!,async file=>{assert.ok(file.bytes.length);return threeProof});
 assert.equal(accepted.approved,true);assert.equal((await db.collection('users').findOne({id:clear.uid}))?.role,'proveedor');
 assert.equal((await db.collection('audit_log').findOne({target:clear.uid,action:'provider.approve'}))?.actor,'system:provider-review');
 assert.equal((await processProviderReview(db,clear.job!,async()=>{throw Error('No debe repetir')})).state,'ignored');
 const uncertain=await applicant('automatico-dudoso','GOML900101HDFRRL09');
 assert.equal((await processProviderReview(db,uncertain.job!,async()=>proof(uncertain.declared,74))).approved,false);
 assert.equal((await db.collection('providers').findOne({id:uncertain.uid}))?.status,'Pendiente');
 const replacement=(await upload(env,uncertain.session.cookie,'document')).data.id;
 const before=messages.length;
 await request(automaticEnv,'provider/identity-correction',{previousDocument:uncertain.document,document:replacement,identity:uncertain.declared},uncertain.session.cookie);
 assert.equal(messages.length,before+1);
 const paused=await applicant('automatico-pausado','GOML900101HDFRRK09');
 let release!:(value:any)=>void;let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve});
 const pending=processProviderReview(db,paused.job!,()=>{entered();return new Promise(resolve=>{release=resolve})});await started;
 assert.equal((await processProviderReview(db,paused.job!,async()=>{throw Error('Otro motor no debe leer')})).state,'busy');
 await request(automaticEnv,'admin/settings',{providerAutomaticReview:false},admin.cookie);
 release(proof(paused.declared));assert.equal((await pending).state,'cancelled');
 assert.equal((await db.collection('providers').findOne({id:paused.uid}))?.status,'Pendiente');
 assert.equal((await db.collection('users').findOne({id:paused.uid}))?.role,'cliente');
 await request(env,'approve',{id:paused.uid},admin.cookie);
 assert.equal((await db.collection('providers').findOne({id:paused.uid}))?.status,'Aprobada');
 await request(automaticEnv,'admin/settings',{providerAutomaticReview:true},admin.cookie);
 const failed=await applicant('automatico-fallo','GOML900101HDFRRJ09');
 for(let attempt=0;attempt<3;attempt++)await processProviderReview(db,failed.job!,async()=>{throw Error('Carga simulada fallida')});
 const saved=await db.collection('providers').findOne({id:failed.uid});assert.equal(saved?.status,'Pendiente');assert.equal(saved?.analysis.outcome,'review');
 const brokenQueue={...env,PROVIDER_REVIEW_QUEUE:{send:async()=>{throw Error('Cola no disponible')}}};
 const unsent=await applicant('automatico-sin-cola','GOML900101HDFRRH09',brokenQueue);
 assert.equal((await request(env,'me',undefined,unsent.session.cookie)).data.application.automaticReview.state,'manual');
 const transaction=await applicant('automatico-transaccion','GOML900101HDFRRG09');
 await db.command({collMod:'audit_log',validator:{$jsonSchema:{bsonType:'object',required:['forced_failure']}}});
 assert.equal((await processProviderReview(db,transaction.job!,async()=>proof(transaction.declared))).state,'retry');
 assert.equal((await db.collection('providers').findOne({id:transaction.uid}))?.status,'Pendiente');
 assert.equal((await db.collection('users').findOne({id:transaction.uid}))?.role,'cliente');
 assert.equal((await db.collection('provider_review_jobs').findOne({_id:transaction.job! as any}))?.state,'queued');
 assert.equal(await db.collection('audit_log').countDocuments({target:clear.uid,action:'provider.approve'}),1);
});

test('Revisión automática: permisos, evidencia, idempotencia, carreras y transacción completa',async(t)=>{
 const {db,env,close}=await fixture();t.after(close);
 const admin=await request(env,'register',credentials('admin-analisis'));
 const adminId=(await request(env,'me',undefined,admin.cookie)).data.user.id;
 await db.collection('users').updateOne({id:adminId},{$set:{role:'admin'}});
 async function applicant(name:string,curp:string){
  const session=await request(env,'register',credentials(name));
  const id=(await request(env,'me',undefined,session.cookie)).data.user.id;
  const photo=(await upload(env,session.cookie,'photo')).data.id,document=(await upload(env,session.cookie,'document')).data.id;
  const declared={...identity,curp};
  await request(env,'apply',{trades:['Plomería'],experience:'Experiencia de prueba',zone:'León',description:'Prueba sintética',photo,document,identity:declared,analysis:{outcome:'approved'}},session.cookie,201);
  const reading={values:declared,confidence:Object.fromEntries(identityKeys.map(k=>[k,96]))};
  return {session,id,document,payload:{id,document,runId:crypto.randomUUID(),evidence:{original:reading,processed:reading,warnings:[]}}};
 }
 const a=await applicant('proveedor-auto','GOML900101HDFRRN09');
 assert.equal((await db.collection('providers').findOne({id:a.id}))?.analysis,undefined);
 await request(env,'admin/provider-analysis',a.payload,a.session.cookie,403);
 await request(env,'admin/provider-analysis',{...a.payload,document:'documento-anterior'},admin.cookie,409);
 const result=(await request(env,'admin/provider-analysis',a.payload,admin.cookie)).data;
 assert.equal(result.approved,true);assert.equal(result.analysis.version,INE_ANALYSIS_VERSION);
 assert.equal((await request(env,'me',undefined,a.session.cookie)).data.user.role,'proveedor');
 await request(env,'admin/provider-analysis',a.payload,admin.cookie);
 assert.equal(await db.collection('audit_log').countDocuments({target:a.id,action:'provider.approve'}),1);
 const profile=(await request(env,'providers/'+a.id)).data;assert.equal(profile.analysis,undefined);assert.equal(profile.identity,undefined);
 const publicList=(await request(env,'providers')).data;assert.ok(publicList.every((p:any)=>p.analysis===undefined&&p.analysis_eligible===undefined));
 const duplicate=await applicant('proveedor-duplicado','GOML900101HDFRRN09');
 const review=(await request(env,'admin/provider-analysis',duplicate.payload,admin.cookie)).data;
 assert.equal(review.approved,false);assert.ok(review.analysis.reasons.some((r:string)=>r.includes('misma CURP')));
 assert.equal((await db.collection('providers').findOne({id:duplicate.id}))?.status,'Pendiente');
 const replacement=(await upload(env,duplicate.session.cookie,'document')).data.id;
 await request(env,'provider/identity-correction',{previousDocument:duplicate.document,document:replacement,identity:{...identity,curp:'GOML900101HDFRRK09'}},duplicate.session.cookie);
 const corrected=await db.collection('providers').findOne({id:duplicate.id});assert.equal(corrected?.analysis,undefined);assert.equal(corrected?.status,'Pendiente');assert.deepEqual(corrected?.trades,['Plomería']);
 await request(env,'admin/provider-analysis',{...duplicate.payload,runId:crypto.randomUUID()},admin.cookie,409);
 const raced=await applicant('proveedor-carrera','GOML900101HDFRRM09');
 const post=(path:string,data:any)=>handle(new Request('https://trade.test/api/'+path,{method:'POST',headers:{cookie:admin.cookie,'content-type':'application/json'},body:JSON.stringify(data)}),env);
 const responses=await Promise.all([post('approve',{id:raced.id}),post('admin/provider-analysis',raced.payload)]);
 assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
 assert.equal(await db.collection('audit_log').countDocuments({target:raced.id,action:'provider.approve'}),1);
 const rollback=await applicant('proveedor-rollback','GOML900101HDFRRL09');
 await db.command({collMod:'audit_log',validator:{$jsonSchema:{bsonType:'object',required:['forced_failure']}}});
 // A failed database transaction is an internal error, not invalid user input.
 await request(env,'approve',{id:rollback.id},admin.cookie,500);
 assert.equal((await db.collection('providers').findOne({id:rollback.id}))?.status,'Pendiente');
 assert.equal((await db.collection('users').findOne({id:rollback.id}))?.role,'cliente');
 assert.equal(await db.collection('audit_log').countDocuments({target:rollback.id}),0);
});

test('Datos privados de INE: validación estructural y exclusión de campos ajenos',()=>{
 const normalized=validateIneIdentity({...identity,curp:' goml 900101 hdfr rn09 '});
 assert.equal(normalized.curp,identity.curp);
 assert.equal(normalized.codigoPostal,'00100');
 assert.equal(normalized.apellidoMaterno,'LOPEZ');
 assert.equal(validateIneIdentity({...identity,sexo:'NB'}).sexo,'NB');
 assert.equal(validateIneIdentity({...identity,sexo:'NB',curp:'GOML900101XDFRRN09'}).sexo,'NB');
 for(const patch of [{curp:'GOML990299HDFRRN09'},{curp:'GOML900101MDFRRN09'},{sexo:''},{codigoPostal:'100'},{fechaNacimiento:'2099-01-01'},{fechaNacimiento:'1990-02-30'},{fechaNacimiento:'0000-01-01'},{fechaNacimiento:'1991-01-01'},{vigencia:'2030-2020'}])
  assert.throws(()=>validateIneIdentity({...identity,...patch}));
 assert.ok(ineIdentityErrors({...identity,curp:'BAD'}).curp);
 assert.throws(()=>validateIneIdentity({...identity,claveElector:'NO DEBE EXISTIR'}));
});

test('La base de datos conserva el marcador NB en un registro privado',async t=>{
 const {db,close}=await fixture();t.after(close);
 const synthetic=validateIneIdentity({...identity,sexo:'NB',curp:'GOML900101XDFRRN09'});
 await db.collection('providers').insertOne({id:'ine-nb-sintetico',trade:'Plomería',trades:['Plomería'],experience:'Ejemplo',zone:'Ejemplo',description:'Ejemplo',photo:'archivo-ejemplo',document:'documento-ejemplo',identity:synthetic,status:'Pendiente',active:true});
 const record=await db.collection('providers').findOne({id:'ine-nb-sintetico'});
 assert.equal(record?.identity.sexo,'NB');
});

test('Mapa opcional: compatibilidad, coordenadas válidas y privacidad hasta la asignación',async(t)=>{
 const {db,env,close}=await fixture();t.after(close);
 await preparePresentation(db,{profile:png,document:png,before:png,after:png,trades:{'Plomería':png}});
 const previous=await db.collection('requests').findOne({id:'presentation-active'});
 const user=await request(env,'register',credentials('cliente-mapa'));
 const worker=await request({...env,DEMO_ENABLED:'true'},'demo',{role:'proveedor'});
 const outsider=await request(env,'register',credentials('externo-mapa'));
 const usersBefore=await db.collection('users').find({}).sort({id:1}).toArray();
 const input={trade:'Plomería',description:'Servicio con mapa',date:'2099-01-01'};
 const point={lat:21.122,lng:-101.68,address:'Puerta de prueba 458'};
 const rid=(await request(env,'requests',{...input,location:point},user.cookie,201)).data.id;
 assert.deepEqual((await request(env,'requests/'+rid,undefined,user.cookie)).data.location,point);
 const available=(await request(env,'requests?scope=available',undefined,worker.cookie)).data;
 assert.ok(available.some((r:any)=>r.id===rid));assert.ok(available.every((r:any)=>!Object.hasOwn(r,'location')));
 const before=(await request(env,'requests/'+rid,undefined,worker.cookie)).data;
 assert.equal(before.location,undefined);assert.equal(before.locationShared,true);
 await request(env,'requests/'+rid,undefined,outsider.cookie,403);
 await request(env,'quote',{request:rid,price:950,description:'Reparación de conexión'},worker.cookie,201);
 const detail=(await request(env,'requests/'+rid,undefined,user.cookie)).data;
 await request(env,'accept',{id:detail.quotes[0].id},user.cookie);
 assert.deepEqual((await request(env,'requests/'+rid,undefined,worker.cookie)).data.location,point);
 assert.deepEqual((await request(env,'requests?scope=assigned',undefined,worker.cookie)).data.find((r:any)=>r.id===rid).location,point);
 const legacy=(await request(env,'requests',input,user.cookie,201)).data.id;
 assert.equal((await request(env,'requests/'+legacy,undefined,user.cookie)).data.location,undefined);
 assert.deepEqual(await db.collection('requests').findOne({id:'presentation-active'}),previous);
 assert.deepEqual(await db.collection('users').find({}).sort({id:1}).toArray(),usersBefore);
 for(const location of [{lat:91,lng:0},{lat:0,lng:181},{lat:'21',lng:0},[],{lat:0,lng:0,address:{$ne:null}},{lat:0,lng:0,address:'x'.repeat(301)}])await request(env,'requests',{...input,location},user.cookie,400);
 assert.equal(serviceLocation(undefined),undefined);assert.equal(serviceLocation(null),undefined);
 assert.deepEqual(serviceLocation({lat:0,lng:0,address:'  referencia  ',unsafe:'omitido'}),{lat:0,lng:0,address:'referencia'});
 assert.equal(new URL(directionsUrl(point)).searchParams.get('destination'),'21.122,-101.68');
});
async function upload(env:any,cookie:string,kind:string,rid?:string,expected=201){const f=new FormData();f.set('file',new File([png],'demo.png',{type:'image/png'}));f.set('kind',kind);if(rid)f.set('request',rid);return request(env,'upload',f,cookie,expected)}
function ok(hu:string,scenario:string){records.push({historia:hu,escenario:scenario,esperado:'Operación permitida con datos persistidos; restricciones respetadas',obtenido:'Aserciones correctas',estado:'aprobado'})}

test('Carga de imágenes: acepta 5 MB y conserva el límite superior',async(t)=>{
 const {env,close}=await fixture();t.after(close);
 const user=await request(env,'register',credentials('limite-imagen'));
 const bytes=new Uint8Array(5*1024*1024);bytes.set(png);
 const form=new FormData();form.set('kind','photo');form.set('file',new File([bytes],'limite.png',{type:'image/png'}));
 const saved=await request(env,'upload',form,user.cookie,201);
 const image=await handle(new Request('https://trade.test/api/files/'+saved.data.id,{headers:{cookie:user.cookie}}),env);
 assert.equal(image.status,200);assert.equal((await image.arrayBuffer()).byteLength,bytes.byteLength);
 const large=new FormData();large.set('kind','photo');large.set('file',new File([bytes,new Uint8Array(1)],'grande.png',{type:'image/png'}));
 const rejected=await request(env,'upload',large,user.cookie,400);assert.match(rejected.data.error,/5 MB/);
});
test('Validaciones de importes, estrellas y fechas',()=>{assert.equal(price('150.59'),150.59);for(const n of [0,-1,'abc',Infinity])assert.throws(()=>price(n));for(const n of [0,6,2.5,'x'])assert.throws(()=>stars(n));assert.throws(()=>date('2026-02-30'));assert.throws(()=>date('2000-01-01'));ok('HU-08, HU-11, HU-19','Valores inválidos rechazados')});

test('Presentación: imágenes recuperables, casos coherentes y datos ajenos conservados',async(t)=>{
 const {db,env,close}=await fixture();t.after(close);
 const normal=await request(env,'register',credentials('cuenta-normal'));
 const saved=(await request(env,'requests',{trade:'Plomería',description:'Solicitud ajena a los ejemplos',date:new Date(Date.now()+86400000).toISOString().slice(0,10)},normal.cookie,201)).data.id;
 const assets={profile:png,document:png,before:png,after:png,trades:{'Plomería':png}};
 await preparePresentation(db,assets);
 await preparePresentation(db,assets);
 assert.ok(await db.collection('requests').findOne({id:saved}));
 assert.equal(await db.collection('requests').countDocuments({id:{$in:presentationIds}}),5);
 const missing=await db.collection('files').aggregate([{$lookup:{from:'file_objects',localField:'id',foreignField:'_id',as:'object'}},{$match:{object:{$size:0}}}]).toArray();assert.equal(missing.length,0);
 const teamEnv={...env,DEMO_ENABLED:'true'};
 const overview=await request(teamEnv,'demo-status');assert.equal(overview.data.prepared,true);
 await request(teamEnv,'demo-catalog',{});
 const client=await request(teamEnv,'demo',{role:'cliente'}),worker=await request(teamEnv,'demo',{role:'proveedor'}),admin=await request(teamEnv,'demo',{role:'admin'});
 const publicPhoto=await handle(new Request('https://trade.test/api/files/catalog-provider-1-avatar'),teamEnv);assert.equal(publicPhoto.status,200);assert.deepEqual(new Uint8Array(await publicPhoto.arrayBuffer()),new Uint8Array(png));
 const localWithEmptyR2=await handle(new Request('https://trade.test/api/files/catalog-provider-1-avatar'),{...teamEnv,BUCKET:{get(){throw Error('No debe consultar R2 cuando MongoDB está seleccionado.')}}});assert.equal(localWithEmptyR2.status,200);
 await request(teamEnv,'files/presentation-applicant-document',undefined,client.cookie,403);
 const privateDocument=await handle(new Request('https://trade.test/api/files/presentation-applicant-document',{headers:{cookie:admin.cookie}}),teamEnv);assert.equal(privateDocument.status,200);
 await request(teamEnv,'quote',{request:'presentation-new',price:900,description:'Diagnóstico y reparación de la conexión.'},worker.cookie,201);
 const detail=(await request(teamEnv,'requests/presentation-new',undefined,client.cookie)).data;assert.equal(detail.quotes.length,1);
 await request(teamEnv,'accept',{id:detail.quotes[0].id},client.cookie);
 await request(teamEnv,'finish',{request:'presentation-assigned'},worker.cookie);
 await request(teamEnv,'confirm',{request:'presentation-finished'},client.cookie);
 await request(teamEnv,'review',{request:'presentation-finished',stars:5,comment:'Resultado revisado.'},client.cookie);
 await request(teamEnv,'approve',{id:'presentation-applicant'},admin.cookie);
 ok('Presentación','Casos preparados con imágenes, permisos, roles y restablecimiento sin borrar solicitudes ajenas');
});
test('Flujo integrado completo de 20 historias y permisos',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const events=captureLogs(t);Object.assign(env,{LOG_LEVEL:'debug'});
 await request(env,'requests',undefined,'',401);
 const client=await request(env,'register',credentials('ana'));ok('HU-01','Registro de cuenta con nombre, correo y contraseña');await request(env,'register',credentials('ana'),'',409);await request(env,'register',{...credentials('short'),password:'abc'},'',400);await request(env,'login',{...credentials('ana'),password:'wrong'},'',401);
 const login=await request(env,'login',credentials('ana'));assert.equal((await request(env,'me',undefined,login.cookie)).data.user.name,'ana');ok('HU-02','Acceso válido y rechazo de contraseña incorrecta');
 const worker=await request(env,'register',credentials('luis')),other=await request(env,'register',credentials('other')),admin=await request(env,'register',credentials('admin'));await db.collection('users').updateOne({email:'admin@example.test'},{$set:{role:'admin'}});const workerId=(await request(env,'me',undefined,worker.cookie)).data.user.id;
 await request(env,'applications',undefined,client.cookie,403);await request(env,'approve',{id:workerId},client.cookie,403);await request(env,'requests?scope=available',undefined,worker.cookie,403);
 const photo=(await upload(env,worker.cookie,'photo')).data.id,document=(await upload(env,worker.cookie,'document')).data.id;
 await request(env,'apply',{trade:'Plomería',experience:'5 años',zone:'León',description:'Plomería residencial',photo,document},worker.cookie,400);
 await request(env,'apply',{trade:'Plomería',experience:'5 años',zone:'León',description:'Plomería residencial',photo,document,identity:{...identity,claveElector:'PROHIBIDO'}},worker.cookie,400);
 await request(env,'apply',{trade:'Plomería',experience:'5 años',zone:'León',description:'Plomería residencial',photo,document,identity},worker.cookie,201);
 const ownApplication=(await request(env,'me',undefined,worker.cookie)).data.application;
 assert.equal(ownApplication.status,'Pendiente');assert.deepEqual(ownApplication.identity,identity);
 assert.equal((await request(env,'providers')).data.length,0);
 const adminApplication=(await request(env,'applications',undefined,admin.cookie)).data.find((item:any)=>item.id===workerId);
 assert.deepEqual(adminApplication.identity,identity);ok('HU-03','Solicitud pendiente con documentos e información obligatoria');
 for(const [cookie,expected] of [[worker.cookie,200],[admin.cookie,200],[other.cookie,403],['',403]] as const){const headers=new Headers();if(cookie)headers.set('cookie',cookie);const response=await handle(new Request('https://trade.test/api/files/'+document,{headers}),env);assert.equal(response.status,expected);if(expected===200)assert.equal(response.headers.get('cache-control'),'private, no-store')}
 await request(env,'approve',{id:workerId},admin.cookie);assert.equal((await request(env,'me',undefined,worker.cookie)).data.application.status,'Aprobada');ok('HU-04','Solo administración aprueba y habilita proveedores');
 await request(env,'requests',{trade:'Plomería',description:'Fuga en mi casa',date:'2099-01-01'},worker.cookie,403);await request(env,'requests',{trade:'Pintura',description:'Pintar recámara',date:'2099-01-01'},worker.cookie,201);ok('Flujo','Un proveedor no publica solicitudes de su propio oficio, pero sí de otros');
 const rita=await request(env,'register',credentials('rita'));const ritaPhoto=(await upload(env,rita.cookie,'photo')).data.id,ritaDoc=(await upload(env,rita.cookie,'document')).data.id;const ritaApply={trade:'Electricidad',experience:'2 años',zone:'León',description:'Instalaciones',photo:ritaPhoto,document:ritaDoc,identity};
 await request(env,'apply',ritaApply,rita.cookie,201);assert.equal((await request(env,'applications',undefined,admin.cookie)).data[0].status,'Pendiente');await request(env,'reject',{id:(await request(env,'me',undefined,rita.cookie)).data.user.id},client.cookie,403);await request(env,'reject',{id:(await request(env,'me',undefined,rita.cookie)).data.user.id},admin.cookie,400);await request(env,'reject',{id:(await request(env,'me',undefined,rita.cookie)).data.user.id,reason:'La identificación no se lee.'},admin.cookie);assert.equal((await request(env,'me',undefined,rita.cookie)).data.application.reason,'La identificación no se lee.');assert.equal((await request(env,'me',undefined,rita.cookie)).data.application.status,'Rechazada');await request(env,'apply',ritaApply,rita.cookie,201);assert.equal((await request(env,'me',undefined,rita.cookie)).data.application.status,'Pendiente');await request(env,'apply',ritaApply,rita.cookie,409);ok('Flujo','Administración rechaza registros pendientes; el proveedor puede volver a enviarlo');
 await request(env,'users',undefined,client.cookie,403);const people=(await request(env,'users',undefined,admin.cookie)).data;assert.ok(people.length>=4);assert.ok(people.every((p:any)=>p.hash===undefined&&p.salt===undefined));assert.equal(people.find((p:any)=>p.id===workerId).provider_status,'Aprobada');ok('Administración','Directorio de clientes y proveedores solo para administración y sin contraseñas');
 await request(env,'requests',{trade:'Pintura',description:'Prueba de administración',date:'2099-01-01'},admin.cookie,403);ok('Administración','Las cuentas de administración no publican solicitudes de servicio');
 const adminPhoto=(await upload(env,admin.cookie,'photo')).data.id,adminDoc=(await upload(env,admin.cookie,'document')).data.id;await request(env,'apply',{trade:'Pintura',experience:'1 año',zone:'León',description:'Prueba',photo:adminPhoto,document:adminDoc,identity},admin.cookie,403);assert.equal((await request(env,'me',undefined,admin.cookie)).data.application,null);ok('Administración','Las cuentas de administración no se registran como proveedores');
 const found=(await request(env,'providers?trade='+encodeURIComponent('Plomería'))).data;assert.equal(found.length,1);assert.equal(found[0].identity,undefined);assert.equal((await request(env,'providers?trade='+encodeURIComponent('Pintura'))).data.length,0);ok('HU-05','Filtro por oficio y exclusión de perfiles pendientes');const profile=(await request(env,'providers/'+workerId)).data;for(const key of ['name','photo','trade','experience','description','status'])assert.ok(profile[key]);assert.equal(profile.document,undefined);assert.equal(profile.identity,undefined);ok('HU-06','Perfil público completo sin documento privado');await request(env,'files/'+document,undefined,other.cookie,403);
 const future='2099-01-01';const rid=(await request(env,'requests',{trade:'Plomería',description:'Fuga bajo el lavabo',date:future},client.cookie,201)).data.id;ok('HU-08','Solicitud asociada a su cliente');await request(env,'requests',{trade:'Otro',description:'Fuga',date:future},client.cookie,400);
 const problem=(await upload(env,client.cookie,'problem',rid)).data.id;assert.ok((await request(env,'requests/'+rid,undefined,client.cookie)).data.files.some((f:any)=>f.id===problem));assert.equal((await request(env,'requests?scope=mine',undefined,client.cookie)).data.find((item:any)=>item.id===rid).problem_file,problem);ok('HU-09','Imagen almacenada y asociada a solicitud');await upload(env,other.cookie,'problem',rid,403);
 const bad=new FormData();bad.set('file',new File(['<script>bad</script>'],'fake.png',{type:'image/png'}));bad.set('kind','photo');await request(env,'upload',bad,client.cookie,400);
 const otherTrade=(await request(env,'requests',{trade:'Pintura',description:'Pintar cocina',date:future},client.cookie,201)).data.id;const available=(await request(env,'requests?scope=available',undefined,worker.cookie)).data;assert.deepEqual(available.map((r:any)=>r.id),[rid]);assert.equal(available[0].problem_file,problem);ok('HU-10','Solo solicitudes activas del oficio registrado');await request(env,'quote',{request:otherTrade,price:50,description:'Pintar'},worker.cookie,403);
 await request(env,'quote',{request:rid,price:850,description:'Reparación y materiales'},worker.cookie,201);ok('HU-11','Cotización con precio y alcance persistida');await request(env,'quote',{request:rid,price:850,description:'Duplicada'},worker.cookie,409);const r=(await request(env,'requests/'+rid,undefined,client.cookie)).data;assert.equal(r.quotes[0].price,850);ok('HU-12','Propietario consulta propuestas recibidas');await request(env,'requests/'+rid,undefined,other.cookie,403);
 await request(env,'accept',{id:r.quotes[0].id},other.cookie,403);await request(env,'accept',{id:r.quotes[0].id},client.cookie);assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.status,'Asignada');assert.equal((await request(env,'requests?scope=assigned',undefined,worker.cookie)).data.find((item:any)=>item.id===rid).problem_file,problem);await request(env,'accept',{id:r.quotes[0].id},client.cookie,409);ok('HU-13','Aceptación única por el propietario');
 await request(env,'confirm',{request:rid},client.cookie,409);await request(env,'review',{request:rid,stars:5},client.cookie,403);await upload(env,other.cookie,'before',rid,403);
 await upload(env,worker.cookie,'before',rid);ok('HU-14','Evidencia inicial solo del proveedor asignado');await upload(env,worker.cookie,'after',rid);ok('HU-15','Evidencia final solo del proveedor asignado');const evidence=(await request(env,'requests/'+rid,undefined,client.cookie)).data.files;assert.ok(evidence.some((f:any)=>f.kind==='before'));assert.ok(evidence.some((f:any)=>f.kind==='after'));ok('HU-16','Evidencias antes y después del mismo servicio disponibles');
 await request(env,'finish',{request:rid},client.cookie,403);await request(env,'finish',{request:rid},worker.cookie);assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.status,'Terminado');ok('HU-17','Proveedor marca terminado');await request(env,'confirm',{request:rid},worker.cookie,403);await request(env,'confirm',{request:rid},client.cookie);assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.status,'Completado');ok('HU-18','Cliente confirma completado');
 await request(env,'review',{request:rid,stars:6},client.cookie,400);await request(env,'review',{request:rid,stars:5},client.cookie);assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.review.stars,5);ok('HU-19','Estrellas válidas asociadas a servicio y proveedor');await request(env,'review',{request:rid,comment:'Puntual y claro con el precio.'},client.cookie);assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.review.comment,'Puntual y claro con el precio.');ok('HU-20','Comentario independiente sin perder la calificación');assert.equal((await request(env,'providers/'+workerId)).data.works.length,2);ok('HU-07','Trabajos completados publicados en perfil');
 await db.collection('files').updateOne({id:photo},{$set:{url:'/media/'+photo+'.webp'}});assert.equal((await request(env,'providers')).data.find((p:any)=>p.id===workerId).photo_url,'/media/'+photo+'.webp');assert.ok((await request(env,'providers/'+workerId)).data.works.every((w:any)=>'id' in w));ok('Rendimiento','Fotografías públicas con URL directa; documentos privados siguen protegidos');
 await request(env,'requests',{trade:'Plomería',description:'CSRF',date:future},client.cookie,403,{origin:'https://other.test'});await request(env,'demo',{role:'admin'},'',403);await request(env,'approve',{id:{$ne:null}},admin.cookie,400);await request(env,'confirm',{request:{$ne:null}},client.cookie,400);await request(env,'logout',{},client.cookie);assert.equal((await request(env,'me',undefined,client.cookie)).data.user,null);ok('Seguridad','Acceso por rol, privacidad de documentos, cierre de sesión y origen');
 const teamEnv={...env,DEMO_ENABLED:'true'};
 await request(teamEnv,'demo',{role:'owner'},'',400);
 for(const role of ['cliente','proveedor','admin']){const demoSession=await request(teamEnv,'demo',{role});const identity=(await request(teamEnv,'me',undefined,demoSession.cookie)).data;assert.equal(identity.user.id,'demo-'+role);if(role==='admin')await request(teamEnv,'applications',undefined,demoSession.cookie);}
 await request({...env,DEMO_ENABLED:'false'},'demo',{role:'admin'},'',403);
 // Several trades per provider: catalog, opportunities and own-trade rule use the whole list.
 const multi=await request(env,'register',credentials('multi'));const multiId=(await request(env,'me',undefined,multi.cookie)).data.user.id;const multiPhoto=(await upload(env,multi.cookie,'photo')).data.id,multiDoc=(await upload(env,multi.cookie,'document')).data.id;
 await request(env,'apply',{trades:[],experience:'x',zone:'León',description:'x',photo:multiPhoto,document:multiDoc,identity},multi.cookie,400);await request(env,'apply',{trades:['Pintura','Cerrajería','Pintura'],experience:'4 años',zone:'León',description:'Pintura y cerraduras',photo:multiPhoto,document:multiDoc,identity},multi.cookie,201);
 const multiApp=(await request(env,'me',undefined,multi.cookie)).data.application;assert.deepEqual(multiApp.trades,['Pintura','Cerrajería']);assert.equal(multiApp.trade,'Pintura');await request(env,'approve',{id:multiId},admin.cookie);
 for(const t of ['Pintura','Cerrajería'])assert.ok((await request(env,'providers?trade='+encodeURIComponent(t))).data.some((p:any)=>p.id===multiId));
 const lockReq=(await request(env,'requests',{trade:'Cerrajería',description:'Cambiar chapa',date:'2099-01-01'},other.cookie,201)).data.id;assert.ok((await request(env,'requests?scope=available',undefined,multi.cookie)).data.some((r:any)=>r.id===lockReq));await request(env,'quote',{request:lockReq,price:300,description:'Chapa nueva'},multi.cookie,201);
 await request(env,'requests',{trade:'Cerrajería',description:'Propio',date:'2099-01-01'},multi.cookie,403);ok('Oficios','Un proveedor ofrece varios oficios: catálogo, oportunidades, cotización y regla de oficio propio');
 // Direct requests: asked to one provider, only that provider sees, opens and quotes them.
 const painter=await request(env,'register',credentials('painter'));const painterId=(await request(env,'me',undefined,painter.cookie)).data.user.id;const painterPhoto=(await upload(env,painter.cookie,'photo')).data.id,painterDoc=(await upload(env,painter.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Pintura'],experience:'3 años',zone:'León',description:'Pintura',photo:painterPhoto,document:painterDoc,identity},painter.cookie,201);await request(env,'approve',{id:painterId},admin.cookie);
 await request(env,'requests',{trade:'Plomería',description:'No la ofrece',date:'2099-01-01',provider:multiId},other.cookie,400);await request(env,'requests',{trade:'Pintura',description:'Inexistente',date:'2099-01-01',provider:'no-existe'},other.cookie,404);await request(env,'requests',{trade:'Pintura',description:'Objeto',date:'2099-01-01',provider:{$ne:null}},other.cookie,400);
 const direct=(await request(env,'requests',{trade:'Pintura',description:'Pintar sala, solo para multi',date:'2099-01-01',provider:multiId},other.cookie,201)).data.id;
 assert.ok((await request(env,'requests?scope=available',undefined,multi.cookie)).data.some((r:any)=>r.id===direct));assert.ok(!(await request(env,'requests?scope=available',undefined,painter.cookie)).data.some((r:any)=>r.id===direct));
 await request(env,'requests/'+direct,undefined,painter.cookie,403);await request(env,'quote',{request:direct,price:500,description:'Intruso'},painter.cookie,403);await request(env,'quote',{request:direct,price:600,description:'Pintura de sala'},multi.cookie,201);
 assert.equal((await request(env,'requests/'+direct,undefined,other.cookie)).data.target_name,'multi');assert.equal((await request(env,'requests?scope=mine',undefined,other.cookie)).data.find((r:any)=>r.id===direct).target_name,'multi');ok('Solicitud directa','El cliente pide a un proveedor concreto; solo ese proveedor la ve y cotiza');
 // Active flag is required: the database rejects users and providers without it.
 await assert.rejects(db.collection('users').insertOne({id:'sin-activo',name:'Sin activo',email:'sin-activo@example.test',hash:'x',salt:'x',role:'cliente'}),(e:any)=>e.code===121);ok('Activo','La base de datos rechaza usuarios sin el campo active');
 // Active flag: deactivated providers disappear and cannot quote; deactivated accounts cannot log in.
 assert.equal((await request(env,'me',undefined,worker.cookie)).data.application.active,true);
 await db.collection('providers').updateOne({id:workerId},{$set:{active:false}});assert.ok(!(await request(env,'providers')).data.some((p:any)=>p.id===workerId));await request(env,'providers/'+workerId,undefined,'',404);await request(env,'requests?scope=available',undefined,worker.cookie,403);assert.equal((await request(env,'me',undefined,worker.cookie)).data.user.id,workerId);
 await db.collection('providers').updateOne({id:workerId},{$set:{active:true}});assert.ok((await request(env,'providers')).data.some((p:any)=>p.id===workerId));ok('Activo','Proveedor desactivado oculto del catálogo y sin oportunidades; se puede reactivar');
 await db.collection('users').updateOne({email:'other@example.test'},{$set:{active:false}});assert.equal((await request(env,'me',undefined,other.cookie)).data.user,null);await request(env,'login',credentials('other'),'',403);await db.collection('users').updateOne({email:'other@example.test'},{$set:{active:true}});await request(env,'login',credentials('other'));ok('Activo','Cuenta desactivada sin sesión ni acceso; se puede reactivar');
 const otherId=(await db.collection('users').findOne({email:'other@example.test'}))!.id,adminId=(await db.collection('users').findOne({email:'admin@example.test'}))!.id;const otherLogin=await request(env,'login',credentials('other'));
 await request(env,'account-active',{id:otherId,active:false},worker.cookie,403);await request(env,'account-active',{id:adminId,active:false},admin.cookie,403);await request(env,'provider-active',{id:otherId,active:false},admin.cookie,409);await request(env,'account-active',{id:otherId,active:'no'},admin.cookie,400);
 await request(env,'account-active',{id:otherId,active:false},admin.cookie);assert.equal((await request(env,'me',undefined,otherLogin.cookie)).data.user,null);assert.equal((await request(env,'users',undefined,admin.cookie)).data.find((p:any)=>p.id===otherId).active,false);await request(env,'account-active',{id:otherId,active:true},admin.cookie);await request(env,'login',credentials('other'));
 await request(env,'provider-active',{id:workerId,active:false},admin.cookie);assert.ok(!(await request(env,'providers')).data.some((p:any)=>p.id===workerId));assert.equal((await request(env,'users',undefined,admin.cookie)).data.find((p:any)=>p.id===workerId).provider_active,false);await request(env,'provider-active',{id:workerId,active:true},admin.cookie);assert.ok((await request(env,'providers')).data.some((p:any)=>p.id===workerId));ok('Administración','Administración desactiva y reactiva cuentas y proveedores; nunca otra cuenta de administración');

 for(const message of ['cuenta registrada','login fallido','login exitoso','archivo almacenado','solicitud creada','cotización enviada','cotización aceptada','servicio terminado','servicio completado','reseña guardada','revisión de proveedor completada','request iniciado','consulta de base de datos completada'])assert.ok(events.some(e=>e.msg===message),message);
 const quoteEvent=events.find(e=>e.msg==='cotización enviada'&&e.amount===850);assert.equal(quoteEvent.currency,'MXN');assert.ok(quoteEvent.serviceRequestId);assert.ok(quoteEvent.quoteId);assert.ok(quoteEvent.userId);assert.ok(quoteEvent.requestId);
 assert.ok(events.some(e=>e.msg==='login fallido'&&e.code==='INVALID_CREDENTIALS'));
 const logs=JSON.stringify(events);for(const secret of [credentials('ana').password,credentials('ana').email,identity.curp,client.cookie.split('=')[1]])assert.ok(!logs.includes(secret),'No secretos en logs');
 console.log('TRADE_TEST_REPORT='+JSON.stringify(records));});
test('Cuenta: ajustes, contraseña, desactivación y recuperación',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const ana=await request(env,'register',credentials('ana'));const admin=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const anaId=(await request(env,'me',undefined,ana.cookie)).data.user.id;assert.ok((await db.collection('users').findOne({id:anaId}))!.created_at);
 // Name and avatar
 await request(env,'account',{name:'Ana López'},ana.cookie);assert.equal((await request(env,'me',undefined,ana.cookie)).data.user.name,'Ana López');
 await request(env,'account',{},ana.cookie,400);await request(env,'account',{name:'x'},'',401);
 const avatar=(await upload(env,ana.cookie,'avatar')).data.id;await request(env,'account',{photo:avatar},ana.cookie);assert.equal((await request(env,'me',undefined,ana.cookie)).data.user.photo_url,'/api/files/'+avatar);
 const otherAvatar=(await upload(env,admin.cookie,'avatar')).data.id;await request(env,'account',{photo:otherAvatar},ana.cookie,400);
 await request(env,'account',{photo:null},ana.cookie);assert.equal((await request(env,'me',undefined,ana.cookie)).data.user.photo,null);
 // Password change keeps this session and closes the others
 const second=await request(env,'login',credentials('ana'));
 await request(env,'account-password',{current:'mal',password:'Otra-clave-segura-1'},ana.cookie,403);await request(env,'account-password',{current:credentials('ana').password,password:'corta'},ana.cookie,400);
 await request(env,'account-password',{current:credentials('ana').password,password:'Otra-clave-segura-1'},ana.cookie);
 assert.ok((await request(env,'me',undefined,ana.cookie)).data.user);assert.equal((await request(env,'me',undefined,second.cookie)).data.user,null);
 await request(env,'login',credentials('ana'),'',401);await request(env,'login',{...credentials('ana'),password:'Otra-clave-segura-1'});
 // Recovery: request, admin issues a link, link sets a new password once
 const forgot=(await request(env,'forgot',{email:'ana@example.test'})).data;const unknown=(await request(env,'forgot',{email:'nadie@example.test'})).data;assert.equal(forgot.message,unknown.message);
 await request(env,'password-resets',undefined,ana.cookie,403);const open=(await request(env,'password-resets',undefined,admin.cookie)).data;assert.equal(open.length,1);assert.equal(open[0].email,'ana@example.test');assert.equal(open[0].token_hash,undefined);
 await request(env,'reset-link',{id:anaId},ana.cookie,403);const link=(await request(env,'reset-link',{id:anaId},admin.cookie)).data.path as string;const token=link.split('/').pop()!;
 assert.ok(!(await db.collection('password_resets').findOne({token_hash:token})));
 assert.deepEqual((await request(env,'reset/'+token)).data,{valid:true,name:'Ana López'});assert.equal((await request(env,'reset/otro')).data.valid,false);
 await request(env,'reset',{token,password:'corta'},'',400);await request(env,'reset',{token,password:'Clave-recuperada-22'});await request(env,'reset',{token,password:'Clave-recuperada-33'},'',410);
 await request(env,'login',{...credentials('ana'),password:'Clave-recuperada-22'});
 const expired=(await request(env,'reset-link',{id:anaId},admin.cookie)).data.path.split('/').pop();await db.collection('password_resets').updateOne({user_id:anaId,status:'Enviada'},{$set:{expires:Date.now()-1}});await request(env,'reset',{token:expired,password:'Clave-vencida-44'},'',410);
 // Closing one's own account; admins cannot
 await request(env,'account-deactivate',{password:'x'},admin.cookie,403);
 const session=await request(env,'login',{...credentials('ana'),password:'Clave-recuperada-22'});await request(env,'account-deactivate',{password:'mal'},session.cookie,403);
 await request(env,'account-deactivate',{password:'Clave-recuperada-22'},session.cookie);assert.equal((await request(env,'me',undefined,session.cookie)).data.user,null);
 await request(env,'login',{...credentials('ana'),password:'Clave-recuperada-22'},'',403);
});
test('Administración: tablero, ficha de persona, motivos y bitácora',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const luis=await request(env,'register',credentials('luis'));const luisId=(await request(env,'me',undefined,luis.cookie)).data.user.id;
 const photo=(await upload(env,luis.cookie,'photo')).data.id,document=(await upload(env,luis.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Plomería',photo,document,identity},luis.cookie,201);
 await request(env,'admin/summary',undefined,luis.cookie,403);
 let summary=(await request(env,'admin/summary',undefined,boss.cookie)).data;assert.equal(summary.attention.registrations,1);assert.equal(summary.roles.admin,1);assert.equal(summary.week.people,2);
 await request(env,'approve',{id:luisId},boss.cookie);
 await request(env,'provider-active',{id:luisId,active:false,reason:'Quejas por puntualidad'},boss.cookie);assert.equal((await request(env,'me',undefined,luis.cookie)).data.application.deactivated_reason,'Quejas por puntualidad');
 await request(env,'provider-active',{id:luisId,active:true},boss.cookie);
 await request(env,'account-active',{id:luisId,active:false,reason:'Cuenta duplicada'},boss.cookie);
 const blocked=await handle(new Request('https://trade.test/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(credentials('luis'))}),env);assert.equal(blocked.status,403);assert.match((await blocked.json() as any).error,/Cuenta duplicada/);
 await request(env,'account-active',{id:luisId,active:true},boss.cookie);
 const card=(await request(env,'admin/people/'+luisId,undefined,boss.cookie)).data;
 assert.equal(card.person.email,'luis@example.test');assert.equal(card.person.hash,undefined);assert.equal(card.registration.status,'Aprobada');assert.equal(card.registration.decided_by,(await db.collection('users').findOne({email:'jefa@example.test'}))!.id);
 assert.deepEqual(card.history.map((h:any)=>h.action),['account.activate','account.deactivate','provider.activate','provider.deactivate','provider.approve']);
 assert.equal(card.history[1].detail,'Cuenta duplicada');assert.equal(card.history[0].actor_name,'jefa');
 await request(env,'admin/people/nadie',undefined,boss.cookie,404);
 summary=(await request(env,'admin/summary',undefined,boss.cookie)).data;assert.equal(summary.attention.registrations,0);assert.equal(summary.activity.length,5);
});
test('Eliminar usuario: permisos, confirmación, archivos y sesión',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const target=await request(env,'register',credentials('luis'));
 const bossId=(await request(env,'me',undefined,boss.cookie)).data.user.id;
 const targetId=(await request(env,'me',undefined,target.cookie)).data.user.id;
 const photo=(await upload(env,target.cookie,'photo')).data.id,document=(await upload(env,target.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Plomería',photo,document,identity},target.cookie,201);
 await db.collection('password_resets').insertOne({id:'reset-test',user_id:targetId,status:'Solicitada',requested:new Date().toISOString(),token_hash:null,expires:null,issued_by:null});
 await db.collection('audit_log').insertOne({id:'audit-test',at:new Date().toISOString(),actor:bossId,actor_name:'jefa',action:'account.note',target:targetId,target_name:'luis',detail:'Correo de la persona'});
 await request(env,'admin/user-delete',{id:targetId,email:'luis@example.test'},target.cookie,403);
 await request(env,'admin/user-delete',{id:bossId,email:'jefa@example.test'},boss.cookie,403);
 await request(env,'admin/user-delete',{id:'inexistente',email:'nadie@example.test'},boss.cookie,404);
 await request(env,'admin/user-delete',{id:targetId,email:'errado@example.test'},boss.cookie,400);
 assert.equal((await db.collection('users').findOne({id:targetId}))?.email,'luis@example.test');
 await request(env,'admin/user-delete',{id:targetId,email:'luis@example.test'},boss.cookie);
 const erased=await db.collection('users').findOne({id:targetId});
 assert.equal(erased?.role,'eliminado');assert.equal(erased?.active,false);assert.notEqual(erased?.email,'luis@example.test');
 assert.equal(await db.collection('providers').countDocuments({id:targetId}),0);
 assert.equal(await db.collection('files').countDocuments({owner:targetId}),0);
 assert.equal(await db.collection('file_objects').countDocuments({_id:{$in:[photo,document]}}),0);
 assert.equal(await db.collection('sessions').countDocuments({user_id:targetId}),0);
 assert.equal(await db.collection('password_resets').countDocuments({user_id:targetId}),0);
 const oldAudit=await db.collection('audit_log').findOne({id:'audit-test'});assert.equal(oldAudit?.target_name,null);assert.equal(oldAudit?.detail,null);
 assert.equal((await request(env,'me',undefined,target.cookie)).data.user,null);
 await request(env,'login',credentials('luis'),'',401);
 await request(env,'admin/people/'+targetId,undefined,boss.cookie,404);
 await request(env,'admin/user-delete',{id:targetId,email:'luis@example.test'},boss.cookie,404);
 await request(env,'account-active',{id:targetId,active:true},boss.cookie,404);
 await request(env,'admin/role',{id:targetId,admin:true},boss.cookie,404);
 await request(env,'reset-link',{id:targetId},boss.cookie,404);
 assert.ok(!(await request(env,'users',undefined,boss.cookie)).data.some((item:any)=>item.id===targetId));
 assert.equal((await request(env,'admin/summary',undefined,boss.cookie)).data.roles.eliminado,undefined);
 assert.equal((await db.collection('audit_log').findOne({action:'user.delete',target:targetId}))?.target_name,null);
});
test('Eliminar usuario: archivos R2 quedan inaccesibles y se borran tras un reintento',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const objects=new Map<string,Uint8Array>();let failDeletes=true;
 const bucket={
  async put(key:string,data:Uint8Array){objects.set(key,new Uint8Array(data))},
  async get(key:string){const data=objects.get(key);return data?{body:data}:null},
  async delete(key:string){if(failDeletes)throw Error('Fallo temporal');objects.delete(key)}
 };
 const runtime={...env,MONGODB_FILES:'false',BUCKET:bucket};
 const boss=await request(runtime,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const target=await request(runtime,'register',credentials('luis'));
 const targetId=(await request(runtime,'me',undefined,target.cookie)).data.user.id;
 const photo=(await upload(runtime,target.cookie,'photo')).data.id;
 const document=(await upload(runtime,target.cookie,'document')).data.id;
 const result=await request(runtime,'admin/user-delete',{id:targetId,email:'luis@example.test'},boss.cookie);
 assert.equal(result.data.storageCleanupPending,true);
 assert.equal(await db.collection('files').countDocuments({owner:targetId}),0);
 assert.equal(await db.collection('file_deletions').countDocuments({}),2);
 await request(runtime,'files/'+document,undefined,boss.cookie,404);
 failDeletes=false;
 const cleanup=await drainFileDeletions(db,bucket,[photo,document]);
 assert.equal(cleanup.pending,0);
 assert.equal(objects.size,0);
 assert.equal(await db.collection('file_deletions').countDocuments({}),0);
});
test('Eliminar usuario: una carga iniciada antes no restaura archivos',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const objects=new Map<string,Uint8Array>();let release!:()=>void,entered!:()=>void;
 const paused=new Promise<void>(resolve=>{release=resolve});
 const uploading=new Promise<void>(resolve=>{entered=resolve});
 const bucket={
  async put(key:string,data:Uint8Array){objects.set(key,new Uint8Array(data));entered();await paused},
  async get(key:string){const data=objects.get(key);return data?{body:data}:null},
  async delete(key:string){objects.delete(key)}
 };
 const runtime={...env,MONGODB_FILES:'false',BUCKET:bucket};
 const boss=await request(runtime,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const target=await request(runtime,'register',credentials('luis'));
 const targetId=(await request(runtime,'me',undefined,target.cookie)).data.user.id;
 const pendingUpload=upload(runtime,target.cookie,'photo',undefined,403);
 await uploading;
 await request(runtime,'admin/user-delete',{id:targetId,email:'luis@example.test'},boss.cookie);
 release();await pendingUpload;
 assert.equal(await db.collection('files').countDocuments({owner:targetId}),0);
 assert.equal(objects.size,0);
});
test('Eliminar usuario: bloquea procesos abiertos y anonimiza historial cerrado',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const owner=await request(env,'register',credentials('ana'));
 const provider=await request(env,'register',credentials('luis'));
 const providerId=(await request(env,'me',undefined,provider.cookie)).data.user.id;
 const ownerId=(await request(env,'me',undefined,owner.cookie)).data.user.id;
 const photo=(await upload(env,provider.cookie,'photo')).data.id,document=(await upload(env,provider.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Servicio',photo,document,identity},provider.cookie,201);
 await request(env,'approve',{id:providerId},boss.cookie);
 const ownRid=(await request(env,'requests',{trade:'Pintura',description:'Descripción privada de solicitud',date:'2099-01-01'},provider.cookie,201)).data.id;
 const rid=(await request(env,'requests',{trade:'Plomería',description:'Servicio en domicilio particular',date:'2099-01-01'},owner.cookie,201)).data.id;
 await request(env,'quote',{request:rid,price:500,description:'Trabajo y materiales'},provider.cookie,201);
 await request(env,'admin/user-delete',{id:providerId,email:'luis@example.test'},boss.cookie,409);
 assert.equal((await db.collection('users').findOne({id:providerId}))?.role,'proveedor');
 await db.collection('requests').updateOne({id:ownRid},{$set:{status:'Cancelada',closed_reason:'Motivo privado de cierre'}});
 await db.collection('requests').updateOne({id:rid},{$set:{status:'Completado',provider:providerId}});
 await db.collection('reviews').insertOne({request:rid,provider:providerId,owner:ownerId,stars:5,comment:'Comentario privado',hidden:false});
 await db.collection('reports').insertOne({id:'reporte-prueba',request:rid,by:ownerId,against:providerId,reason:'Motivo privado',status:'Abierto',created:new Date().toISOString(),previous_status:'Completado',resolution:null,resolved_by:null,resolved_at:null});
 await request(env,'admin/user-delete',{id:providerId,email:'luis@example.test'},boss.cookie,409);
 await db.collection('reports').updateOne({id:'reporte-prueba'},{$set:{status:'Resuelto',resolution:'Resolución privada'}});
 await request(env,'admin/user-delete',{id:providerId,email:'luis@example.test'},boss.cookie);
 assert.equal((await db.collection('requests').findOne({id:rid}))?.provider,providerId);
 assert.equal((await db.collection('requests').findOne({id:ownRid}))?.description,'Solicitud de cuenta eliminada');
 assert.equal((await db.collection('requests').findOne({id:ownRid}))?.closed_reason,undefined);
 assert.equal((await db.collection('quotes').findOne({provider:providerId}))?.description,'Cotización de cuenta eliminada');
 const review=await db.collection('reviews').findOne({request:rid});assert.equal(review?.hidden,true);assert.equal(review?.comment,null);
 const report=await db.collection('reports').findOne({id:'reporte-prueba'});assert.equal(report?.reason,'Cuenta eliminada');assert.equal(report?.resolution,null);
});
test('Eliminar usuario: dos administradores no pueden eliminar dos veces la misma cuenta',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const first=await request(env,'register',credentials('jefa'));
 const second=await request(env,'register',credentials('jefe'));
 const target=await request(env,'register',credentials('ana'));
 await db.collection('users').updateMany({email:{$in:['jefa@example.test','jefe@example.test']}},{$set:{role:'admin'}});
 const targetId=(await request(env,'me',undefined,target.cookie)).data.user.id;
 const run=(cookie:string)=>handle(new Request('https://trade.test/api/admin/user-delete',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({id:targetId,email:'ana@example.test'})}),env);
 const statuses=(await Promise.all([run(first.cookie),run(second.cookie)])).map(response=>response.status).sort();
 assert.ok(statuses.includes(200));assert.ok(statuses.every(status=>[200,404,409].includes(status)));
 assert.equal(await db.collection('audit_log').countDocuments({action:'user.delete',target:targetId}),1);
});
test('Eliminar usuario: dos administradores no pueden eliminarse mutuamente',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const first=await request(env,'register',credentials('jefa'));
 const second=await request(env,'register',credentials('jefe'));
 await db.collection('users').updateMany({email:{$in:['jefa@example.test','jefe@example.test']}},{$set:{role:'admin'}});
 const firstId=(await request(env,'me',undefined,first.cookie)).data.user.id;
 const secondId=(await request(env,'me',undefined,second.cookie)).data.user.id;
 const run=(cookie:string,id:string,email:string)=>handle(new Request('https://trade.test/api/admin/user-delete',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({id,email})}),env);
 const statuses=(await Promise.all([run(first.cookie,secondId,'jefe@example.test'),run(second.cookie,firstId,'jefa@example.test')])).map(response=>response.status).sort();
 assert.equal(statuses[0],200);
 assert.ok([403,409].includes(statuses[1]));
 assert.equal(await db.collection('users').countDocuments({role:'admin',active:{$ne:false}}),1);
 assert.equal(await db.collection('audit_log').countDocuments({action:'user.delete'}),1);
});
test('Eliminar usuario: la degradación simultánea conserva un administrador',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const first=await request(env,'register',credentials('jefa'));
 const second=await request(env,'register',credentials('jefe'));
 await db.collection('users').updateMany({email:{$in:['jefa@example.test','jefe@example.test']}},{$set:{role:'admin'}});
 const firstId=(await request(env,'me',undefined,first.cookie)).data.user.id;
 const secondId=(await request(env,'me',undefined,second.cookie)).data.user.id;
 const run=(cookie:string,path:string,body:unknown)=>handle(new Request('https://trade.test/api/'+path,{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)}),env);
 const statuses=(await Promise.all([
  run(first.cookie,'admin/user-delete',{id:secondId,email:'jefe@example.test'}),
  run(second.cookie,'admin/role',{id:firstId,admin:false})
 ])).map(response=>response.status);
 assert.equal(statuses.filter(status=>status===200).length,1);
 assert.equal(await db.collection('users').countDocuments({role:'admin',active:{$ne:false}}),1);
});
test('Administración cancela un trabajo terminado con motivo visible y luego elimina al cliente',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const client=await request(env,'register',credentials('ana'));
 const worker=await request(env,'register',credentials('luis'));
 const clientId=(await request(env,'me',undefined,client.cookie)).data.user.id;
 const workerId=(await request(env,'me',undefined,worker.cookie)).data.user.id;
 const photo=(await upload(env,worker.cookie,'photo')).data.id,document=(await upload(env,worker.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Servicio',photo,document,identity},worker.cookie,201);
 await request(env,'approve',{id:workerId},boss.cookie);
 const rid=(await request(env,'requests',{trade:'Plomería',description:'Reparar llave',date:'2099-01-01'},client.cookie,201)).data.id;
 await request(env,'quote',{request:rid,price:500,description:'Reparación'},worker.cookie,201);
 const quote=(await request(env,'requests/'+rid,undefined,client.cookie)).data.quotes[0];
 await request(env,'accept',{id:quote.id},client.cookie);
 await request(env,'finish',{request:rid},worker.cookie);
 await request(env,'admin/user-delete',{id:clientId,email:'ana@example.test'},boss.cookie,409);
 await request(env,'admin/request-close',{id:rid,reason:'Se acordó suspender el servicio'},client.cookie,403);
 await request(env,'admin/request-close',{id:rid},boss.cookie,400);
 await request(env,'admin/request-close',{id:rid,reason:'Se acordó suspender el servicio'},boss.cookie);
 await request(env,'admin/request-close',{id:rid,reason:'Repetida'},boss.cookie,409);
 const clientDetail=(await request(env,'requests/'+rid,undefined,client.cookie)).data;
 const workerDetail=(await request(env,'requests/'+rid,undefined,worker.cookie)).data;
 assert.equal(clientDetail.closed_by,'admin');
 assert.equal(clientDetail.closed_reason,'Se acordó suspender el servicio');
 assert.equal(workerDetail.closed_reason,clientDetail.closed_reason);
 assert.equal(workerDetail.quotes[0].status,'Cancelada');
 await request(env,'admin/user-delete',{id:clientId,email:'ana@example.test'},boss.cookie);
 assert.equal((await request(env,'requests/'+rid,undefined,worker.cookie)).data.closed_reason,'Se acordó suspender el servicio');
});
test('Administración retira una cotización y cancela una solicitud directa sin cerrar el trabajo ajeno',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const client=await request(env,'register',credentials('ana'));
 const worker=await request(env,'register',credentials('luis'));
 const workerId=(await request(env,'me',undefined,worker.cookie)).data.user.id;
 const photo=(await upload(env,worker.cookie,'photo')).data.id,document=(await upload(env,worker.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Servicio',photo,document,identity},worker.cookie,201);
 await request(env,'approve',{id:workerId},boss.cookie);
 const general=(await request(env,'requests',{trade:'Plomería',description:'Trabajo abierto',date:'2099-01-01'},client.cookie,201)).data.id;
 await request(env,'quote',{request:general,price:500,description:'Reparación'},worker.cookie,201);
 const quote=(await request(env,'requests/'+general,undefined,client.cookie)).data.quotes[0];
 const profile=(await request(env,'admin/people/'+workerId,undefined,boss.cookie)).data;
 assert.equal(profile.quoted.length,1);
 await request(env,'admin/user-delete',{id:workerId,email:'luis@example.test'},boss.cookie,409);
 await request(env,'admin/quote-withdraw',{id:quote.id,reason:'Cotización retirada por administración'},client.cookie,403);
 await request(env,'admin/quote-withdraw',{id:quote.id},boss.cookie,400);
 await request(env,'admin/quote-withdraw',{id:quote.id,reason:'Cotización retirada por administración'},boss.cookie);
 await request(env,'admin/quote-withdraw',{id:quote.id,reason:'Otra vez'},boss.cookie,409);
 const generalDetail=(await request(env,'requests/'+general,undefined,client.cookie)).data;
 assert.equal(generalDetail.status,'Activa');
 assert.equal(generalDetail.quotes[0].status,'Retirada');
 assert.equal(generalDetail.quotes[0].closed_reason,'Cotización retirada por administración');
 assert.equal((await request(env,'requests/'+general,undefined,worker.cookie)).data.quotes[0].closed_reason,'Cotización retirada por administración');
 const direct=(await request(env,'requests',{trade:'Plomería',description:'Solicitud directa',date:'2099-01-01',provider:workerId},client.cookie,201)).data.id;
 assert.equal((await request(env,'admin/people/'+workerId,undefined,boss.cookie)).data.targeted.length,1);
 await request(env,'admin/user-delete',{id:workerId,email:'luis@example.test'},boss.cookie,409);
 await request(env,'admin/request-close',{id:direct,reason:'Solicitud directa cancelada por administración'},boss.cookie);
 const notice=(await request(env,'requests/'+direct,undefined,worker.cookie)).data;
 assert.equal(notice.closed_reason,'Solicitud directa cancelada por administración');
 assert.equal(notice.location,undefined);
 assert.equal(notice.files.length,0);
 assert.ok((await request(env,'requests?scope=assigned',undefined,worker.cookie)).data.some((row:any)=>row.id===direct&&row.status==='Cancelada'));
 await request(env,'admin/user-delete',{id:workerId,email:'luis@example.test'},boss.cookie);
});
test('Administración resuelve el reporte abierto al cancelar un trabajo en disputa',async t=>{
 const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const client=await request(env,'register',credentials('ana'));
 const worker=await request(env,'register',credentials('luis'));
 const clientId=(await request(env,'me',undefined,client.cookie)).data.user.id;
 const workerId=(await request(env,'me',undefined,worker.cookie)).data.user.id;
 const rid='disputed-job',qid='accepted-quote';
 await db.collection('requests').insertOne({id:rid,owner:clientId,trade:'Plomería',description:'Trabajo en disputa',date:'2099-01-01',status:'En disputa',provider:workerId,quote:qid,created:new Date().toISOString()});
 await db.collection('quotes').insertOne({id:qid,request:rid,provider:workerId,price:500,description:'Trabajo',status:'Aceptada'});
 await db.collection('reports').insertOne({id:'open-report',request:rid,by:clientId,against:workerId,reason:'Problema',status:'Abierto',created:new Date().toISOString(),previous_status:'Asignada',resolution:null,resolved_by:null,resolved_at:null});
 assert.equal((await request(env,'admin/people/'+workerId,undefined,boss.cookie)).data.openReports,1);
 await request(env,'admin/request-close',{id:rid,reason:'Administración cerró el trabajo'},boss.cookie);
 assert.equal((await db.collection('reports').findOne({id:'open-report'}))?.status,'Resuelto');
 assert.equal((await db.collection('quotes').findOne({id:qid}))?.status,'Cancelada');
 assert.equal((await request(env,'requests/'+rid,undefined,client.cookie)).data.report.resolution,'Cancelado por administración: Administración cerró el trabajo');
 assert.equal((await request(env,'requests/'+rid,undefined,worker.cookie)).data.closed_reason,'Administración cerró el trabajo');
});
test('Oficios: catálogo administrado, renombrar, desactivar, importar y exportar',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 assert.deepEqual((await request(env,'trades')).data,['Plomería','Electricidad','Carpintería','Cerrajería','Pintura','Albañilería','Mantenimiento']);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const ana=await request(env,'register',credentials('ana'));
 await request(env,'admin/trade',{name:'Jardinería'},ana.cookie,403);
 await request(env,'admin/trade',{name:'Jardinería'},boss.cookie);await request(env,'admin/trade',{name:'jardinería'},boss.cookie,409);
 assert.ok((await request(env,'trades')).data.includes('Jardinería'));
 await request(env,'requests',{trade:'Jardinería',description:'Podar',date:'2099-01-01'},ana.cookie,201);
 await request(env,'admin/trade',{previous:'Jardinería',name:'Jardinería y poda'},boss.cookie);
 assert.equal((await request(env,'requests?scope=mine',undefined,ana.cookie)).data[0].trade,'Jardinería y poda');
 await request(env,'admin/trade-active',{name:'Jardinería y poda',active:false},boss.cookie);
 assert.ok(!(await request(env,'trades')).data.includes('Jardinería y poda'));
 await request(env,'requests',{trade:'Jardinería y poda',description:'Podar otra vez',date:'2099-01-01'},ana.cookie,400);
 const list=(await request(env,'admin/trades',undefined,boss.cookie)).data;const garden=list.find((t:any)=>t.name==='Jardinería y poda');assert.equal(garden.active,false);assert.equal(garden.requests,1);
 const imported=(await request(env,'admin/trades-import',{text:'Oficio\nTapicería\nPlomería\nVidriería\nTapicería'},boss.cookie)).data;assert.deepEqual(imported,{added:['Tapicería','Vidriería'],existing:['Plomería']});
 const file=await handle(new Request('https://trade.test/api/admin/export/personas',{headers:{cookie:boss.cookie}}),env);assert.equal(file.status,200);assert.match(file.headers.get('content-type')!,/text\/csv/);const body=await file.text();assert.match(body,/"Nombre","Correo"/);assert.match(body,/ana@example\.test/);assert.doesNotMatch(body,/hash|salt/);
 await db.collection('users').updateOne({email:'ana@example.test'},{$set:{name:'=HYPERLINK("x")'}});assert.match(await (await handle(new Request('https://trade.test/api/admin/export/personas',{headers:{cookie:boss.cookie}}),env)).text(),/"'=HYPERLINK/);
 const forbidden=await handle(new Request('https://trade.test/api/admin/export/personas',{headers:{cookie:ana.cookie}}),env);assert.equal(forbidden.status,403);
 assert.ok((await db.collection('audit_log').find({action:{$in:['trade.create','trade.rename','trade.deactivate','trade.import','data.export']}}).toArray()).length>=5);
});
test('Equipo y ajustes: permisos de administración y reglas de la plataforma',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});const bossId=(await request(env,'me',undefined,boss.cookie)).data.user.id;
 const ana=await request(env,'register',credentials('ana'));
 // Team
 await request(env,'admin/role',{email:'ana@example.test',admin:true},ana.cookie,403);
 await request(env,'admin/role',{email:'nadie@example.test',admin:true},boss.cookie,404);
 await request(env,'admin/role',{id:bossId,admin:false},boss.cookie,403);
 await request(env,'admin/role',{email:'ana@example.test',admin:true},boss.cookie);assert.equal((await request(env,'me',undefined,ana.cookie)).data.user.role,'admin');
 assert.equal((await request(env,'admin/team',undefined,boss.cookie)).data.length,2);
 await request(env,'admin/role',{email:'jefa@example.test',admin:false},ana.cookie);
 const anaId=(await request(env,'me',undefined,ana.cookie)).data.user.id;await request(env,'admin/role',{id:anaId,admin:false},ana.cookie,403);
 await db.collection('users').updateOne({id:bossId},{$set:{role:'admin'}});await db.collection('users').updateOne({id:bossId},{$set:{active:false}});
 await request(env,'admin/role',{id:bossId,admin:false},ana.cookie,409);
 await db.collection('users').updateOne({id:bossId},{$set:{active:true}});
 const luis=await request(env,'register',credentials('luis'));const photo=(await upload(env,luis.cookie,'photo')).data.id,document=(await upload(env,luis.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Pintura'],experience:'1 año',zone:'León',description:'Pintura',photo,document,identity},luis.cookie,201);
 await request(env,'admin/role',{email:'luis@example.test',admin:true},boss.cookie,409);
 // Settings
 assert.deepEqual((await request(env,'settings')).data,{registrationOpen:true,providerApplicationsOpen:true});
 await request(env,'admin/settings',{maxOpenRequests:0},boss.cookie,400);await request(env,'admin/settings',{},boss.cookie,400);await request(env,'admin/settings',{registrationOpen:false},luis.cookie,403);
 const saved=(await request(env,'admin/settings',{registrationOpen:false,providerApplicationsOpen:false,maxOpenRequests:1},boss.cookie)).data;assert.equal(saved.maxOpenRequests,1);assert.equal(saved.requestExpiryDays,30);
 await request(env,'register',credentials('tarde'),'',403);
 await request(env,'requests',{trade:'Plomería',description:'Una',date:'2099-01-01'},luis.cookie,201);await request(env,'requests',{trade:'Plomería',description:'Dos',date:'2099-01-01'},luis.cookie,409);
 const rejected=await db.collection('users').findOne({email:'luis@example.test'});await request(env,'reject',{id:rejected!.id,reason:'Prueba'},boss.cookie);
 await request(env,'apply',{trades:['Pintura'],experience:'1 año',zone:'León',description:'Pintura',photo,document,identity},luis.cookie,403);
 assert.ok(await db.collection('audit_log').findOne({action:'settings.update'}));assert.ok(await db.collection('audit_log').findOne({action:'role.admin'}));
});
test('Ciclo de solicitudes y moderación: cancelar, vencer, reportar, resolver y ocultar reseñas',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const ana=await request(env,'register',credentials('ana')),otro=await request(env,'register',credentials('otro'));
 const luis=await request(env,'register',credentials('luis'));const luisId=(await request(env,'me',undefined,luis.cookie)).data.user.id;
 const photo=(await upload(env,luis.cookie,'photo')).data.id,document=(await upload(env,luis.cookie,'document')).data.id;
 await request(env,'apply',{trades:['Plomería'],experience:'5 años',zone:'León',description:'Plomería',photo,document,identity},luis.cookie,201);await request(env,'approve',{id:luisId},boss.cookie);
 const post=async(description:string)=>(await request(env,'requests',{trade:'Plomería',description,date:'2099-01-01'},ana.cookie,201)).data.id as string;
 // Cancel
 const c1=await post('Cancelar');await request(env,'quote',{request:c1,price:300,description:'Visita'},luis.cookie,201);
 await request(env,'cancel',{request:c1},otro.cookie,403);await request(env,'cancel',{request:c1,reason:'Ya lo arreglé'},ana.cookie);
 const cancelled=(await request(env,'requests/'+c1,undefined,ana.cookie)).data;assert.equal(cancelled.status,'Cancelada');assert.equal(cancelled.closed_reason,'Ya lo arreglé');assert.equal(cancelled.quotes[0].status,'No seleccionada');
 await request(env,'cancel',{request:c1},ana.cookie,409);
 assert.ok(!(await request(env,'requests?scope=available',undefined,luis.cookie)).data.some((r:any)=>r.id===c1));
 // Expiry
 const old=await post('Vieja');await db.collection('requests').updateOne({id:old},{$set:{created:new Date(Date.now()-40*86400000).toISOString()}});
 assert.equal((await request(env,'requests?scope=mine',undefined,ana.cookie)).data.find((r:any)=>r.id===old).status,'Vencida');
 await request(env,'admin/settings',{requestExpiryDays:60},boss.cookie);const older=await post('Menos vieja');await db.collection('requests').updateOne({id:older},{$set:{created:new Date(Date.now()-40*86400000).toISOString()}});
 assert.equal((await request(env,'requests/'+older,undefined,ana.cookie)).data.status,'Activa');
 // Report → dispute → resolution
 const job=await post('Fuga');await request(env,'quote',{request:job,price:800,description:'Reparación'},luis.cookie,201);
 await request(env,'report',{request:job,reason:'x'},ana.cookie,409);
 const quote=(await request(env,'requests/'+job,undefined,ana.cookie)).data.quotes[0].id;await request(env,'accept',{id:quote},ana.cookie);await request(env,'finish',{request:job},luis.cookie);
 await request(env,'report',{request:job,reason:'Sigue goteando'},otro.cookie,403);
 await request(env,'report',{request:job,reason:'Sigue goteando'},ana.cookie,201);await request(env,'report',{request:job,reason:'Otra vez'},luis.cookie,409);
 const disputed=(await request(env,'requests/'+job,undefined,ana.cookie)).data;assert.equal(disputed.status,'En disputa');assert.equal(disputed.report.status,'Abierto');
 await request(env,'confirm',{request:job},ana.cookie,409);
 assert.equal((await request(env,'admin/summary',undefined,boss.cookie)).data.attention.reports,1);
 const moderation=(await request(env,'admin/moderation',undefined,boss.cookie)).data;const open=moderation.reports[0];assert.equal(open.by_name,'ana');assert.equal(open.against_name,'luis');assert.equal(open.trade,'Plomería');
 await request(env,'admin/report-resolve',{id:open.id,outcome:'Nada',resolution:'x'},boss.cookie,400);
 await request(env,'admin/report-resolve',{id:open.id,outcome:'Terminado',resolution:'El proveedor volvió y cambió el empaque.'},boss.cookie);await request(env,'admin/report-resolve',{id:open.id,outcome:'Terminado',resolution:'otra'},boss.cookie,409);
 assert.equal((await request(env,'requests/'+job,undefined,ana.cookie)).data.report.resolution,'El proveedor volvió y cambió el empaque.');
 await request(env,'confirm',{request:job},ana.cookie);await request(env,'review',{request:job,stars:1,comment:'Insulto'},ana.cookie);
 // Hide a review: it leaves the profile and the rating
 assert.equal((await request(env,'providers/'+luisId)).data.reviews.length,1);
 await request(env,'admin/review-hidden',{request:job,hidden:true},boss.cookie,400);await request(env,'admin/review-hidden',{request:job,hidden:true,reason:'Lenguaje ofensivo'},boss.cookie);
 assert.equal((await request(env,'providers/'+luisId)).data.reviews.length,0);assert.equal((await request(env,'providers')).data.find((p:any)=>p.id===luisId).rating,null);
 await request(env,'admin/review-hidden',{request:job,hidden:false},boss.cookie);assert.equal((await request(env,'providers')).data.find((p:any)=>p.id===luisId).rating,1);
 // Admin closes a stuck request
 const stuck=await post('Atorada');await request(env,'admin/request-close',{id:stuck},boss.cookie,400);await request(env,'admin/request-close',{id:stuck,reason:'Duplicada'},boss.cookie);await request(env,'admin/request-close',{id:stuck,reason:'Duplicada'},boss.cookie,409);
 assert.equal((await request(env,'requests/'+stuck,undefined,ana.cookie)).data.closed_reason,'Duplicada');
 await request(env,'admin/moderation',undefined,ana.cookie,403);
});
test('Reportes y actividad: números de la plataforma y bitácora filtrable',async(t)=>{const {db,env,close}=await fixture();t.after(close);
 const boss=await request(env,'register',credentials('jefa'));await db.collection('users').updateOne({email:'jefa@example.test'},{$set:{role:'admin'}});
 const ana=await request(env,'register',credentials('ana'));const anaId=(await request(env,'me',undefined,ana.cookie)).data.user.id;
 await request(env,'requests',{trade:'Pintura',description:'Pintar',date:'2099-01-01'},ana.cookie,201);await request(env,'requests',{trade:'Pintura',description:'Pintar 2',date:'2099-01-01'},ana.cookie,201);await request(env,'requests',{trade:'Plomería',description:'Fuga',date:'2099-01-01'},ana.cookie,201);
 await request(env,'admin/analytics',undefined,ana.cookie,403);
 const a=(await request(env,'admin/analytics',undefined,boss.cookie)).data;
 assert.equal(a.months.length,6);assert.equal(a.months[5].requests,3);assert.equal(a.months[0].requests,0);
 assert.deepEqual(a.byTrade[0],{trade:'Pintura',requests:2,completed:0});assert.equal(a.statuses.Activa,3);assert.equal(a.acceptedPrice,null);
 await request(env,'account-active',{id:anaId,active:false,reason:'Spam'},boss.cookie);await request(env,'account-active',{id:anaId,active:true},boss.cookie);await request(env,'admin/trade',{name:'Jardinería'},boss.cookie);
 assert.equal((await request(env,'admin/audit',undefined,boss.cookie)).data.length,3);
 assert.equal((await request(env,'admin/audit?kind=account',undefined,boss.cookie)).data.length,2);
 assert.equal((await request(env,'admin/audit?q=spam',undefined,boss.cookie)).data[0].action,'account.deactivate');
 assert.equal((await request(env,'admin/audit?q=(',undefined,boss.cookie)).data.length,0);
 await request(env,'admin/audit',undefined,ana.cookie,401);
});
