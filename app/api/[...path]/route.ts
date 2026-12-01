import {handle} from '../../../lib/api';
export const dynamic='force-dynamic';
export const runtime='nodejs';
const env=()=>process.env as any;
export const GET=(req:Request)=>handle(req,env());
export const POST=(req:Request)=>handle(req,env());
