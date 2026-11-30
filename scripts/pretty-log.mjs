export function formatPrettyLog(entry,{color=false}={}){
 // Preserve EVERY field, including ISO/UTC time, service and structured errors.
 const json=JSON.stringify(entry,null,2);
 if(!color)return json+'\n';
 return json.replace(/"(?:\\.|[^"\\])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,token=>{
  const code=token.endsWith(':')?36:token.startsWith('"')?32:33;
  return `\x1b[${code}m${token}\x1b[0m`;
 })+'\n';
}
