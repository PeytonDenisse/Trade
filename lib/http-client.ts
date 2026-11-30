// Gateways and hosting limits may return text or HTML instead of our API's JSON.
import {rememberRequestId} from './browser-logs';
export async function readApiResponse<T=any>(response:Response):Promise<T>{
  rememberRequestId(response);
  const text=await response.text();
  let data:any;
  try{data=JSON.parse(text)}catch{/* Handle the HTTP status before reporting malformed JSON. */}
  if(!response.ok){
    const fallback=response.status===413
      ?'El archivo o la solicitud supera el tamaño permitido. Las imágenes admiten hasta 5 MB.'
      :response.status===503
        ?'El servicio no está disponible temporalmente. Intenta de nuevo en unos momentos.'
        :'No se pudo completar la operación. Intenta de nuevo.';
    const support=response.headers.get('x-request-id');
    const message=typeof data?.error==='string'?data.error:fallback;
    throw new Error(message+(response.status>=500&&support&&/^[A-Za-z0-9_-]{1,80}$/.test(support)?` Código de soporte: ${support}.`:''));
  }
  if(data===undefined)throw new Error('El servidor devolvió una respuesta inesperada. Intenta de nuevo.');
  return data as T;
}

export async function api(path:string,data?:any,options?:{signal?:AbortSignal}){
  const response=await fetch('/api/'+path,{
    credentials:'same-origin',cache:'no-store',signal:options?.signal,
    ...(data!==undefined?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{}),
  });
  return readApiResponse(response);
}
