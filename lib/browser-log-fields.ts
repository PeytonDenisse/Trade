// Shared allowlists: diagnostics must not carry form values or recovery URLs.
export const errorTypes=['Error','TypeError','ReferenceError','SyntaxError','RangeError','URIError','EvalError','AggregateError','UnknownError'] as const;
export function safeErrorType(value:unknown){return typeof value==='string'&&(errorTypes as readonly string[]).includes(value)?value:'UnknownError'}
export function safePagePath(value:unknown){
 if(typeof value!=='string')return '/';
 const path=value.split(/[?#]/)[0];
 if(/^\/(?:como-funciona|entrar|registro|recuperar|inicio|solicitudes|solicitudes\/nueva|mi-perfil-proveedor|oportunidades|trabajos|cuenta|guardados|admin)?$/.test(path))return path;
 if(path.startsWith('/admin/personas/'))return '/admin/personas/:id';
 if(/^\/admin\/(tablero|personas|registros|moderacion|reportes|actividad|equipo|configuracion|oficios|recuperaciones)$/.test(path))return path;
 const root=path.split('/')[1];
 if(['proveedores','solicitudes','oportunidades','trabajos','oficios','restablecer'].includes(root))return '/'+root+'/:id';
 return '/:pagina';
}
export function safeAsset(value:unknown){return typeof value==='string'&&/^[A-Za-z0-9_.-]{1,160}\.m?js$/.test(value)?value:undefined}
