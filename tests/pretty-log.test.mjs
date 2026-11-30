import {test} from 'node:test';
import assert from 'node:assert/strict';
import {formatPrettyLog} from '../scripts/pretty-log.mjs';

test('Pretty conserva todo el JSON, la fecha UTC y el objeto Error',()=>{
 const entry={time:'2026-11-13T00:53:14.599Z',level:'error',service:'trade',msg:'operación fallida',code:'INTERNAL_ERROR',requestId:'soporte-001',method:'POST',path:'/api/quote',status:500,duracion_ms:1511,error:{name:'TypeError',message:'Prueba',stack:'TypeError: Prueba\n    at route (api.ts:10)'},details:{values:[1,true,null]}};
 const original=JSON.stringify(entry);
 assert.deepEqual(JSON.parse(formatPrettyLog(entry)),entry);
 const colored=formatPrettyLog(entry,{color:true});
 assert.ok(colored.includes('\x1b['));
 assert.deepEqual(JSON.parse(colored.replace(/\x1b\[[0-9;]*m/g,'')),entry);
 assert.equal(JSON.stringify(entry),original);
});
