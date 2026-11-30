import {mkdirSync,statSync,renameSync,rmSync,appendFileSync,existsSync} from 'node:fs';
import path from 'node:path';
export function appendLog(line,file='logs/app.log'){
 mkdirSync(path.dirname(file),{recursive:true});
 if(existsSync(file)&&statSync(file).size+Buffer.byteLength(line)>5*1024*1024){
  rmSync(file+'.3',{force:true});
  for(let i=2;i>=1;i--)if(existsSync(file+'.'+i))renameSync(file+'.'+i,file+'.'+(i+1));
  renameSync(file,file+'.1');
 }
 appendFileSync(file,line+'\n','utf8');
}
