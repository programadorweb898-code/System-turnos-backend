import {AddressInfo} from "node:net";
import {Server} from "node:http";
import {randomUUID} from "node:crypto";
import jwt from "jsonwebtoken";
import {createApp} from "../../app.js";
import {AppDataSource} from "../../database/data-source.js";
import {env} from "../../config/env.js";
import {User} from "../../database/entities/user.entity.js";
import {UserRepository} from "../auth/user.repository.js";
import {TenantRepository} from "../tenant/tenant.repository.js";
import {JWT_ISSUER,JWT_AUDIENCE} from "../auth/auth.service.js";
import {ReceptionistStore,type Claim,type StoredResult} from "./receptionist.conversation.store.js";
import type {ReceptionistCustomerContext as Ctx,ReceptionistAction as Action,AppointmentView,InterpretationContext,HistoryEntry,Pending,Offer} from "./receptionist.conversation.types.js";
import type {ReceptionistDomain} from "./receptionist.conversation.types.js";
const secret="secreto-prueba-recepcionista-aislado";
const date="2099-02-12",first=date+"T12:00:00.000Z",second=date+"T13:00:00.000Z";
function failure(status:number,code:string){return Object.assign(new Error("simulated"),{status,code});}
class FakeDomain implements ReceptionistDomain {
 business=new Map<string,{name:string;serviceId:string;professionalId:string}>();
 appointments=new Map<string,AppointmentView[]>();
 operations=new Map<string,AppointmentView>();
 calls=0;failAfterCommit=false;conflictNext=false;
 getKey(ctx:Ctx){return [ctx.tenantId,ctx.channel,ctx.customerKey].join(":");}
 async getBusiness(ctx:Ctx){return {name:this.business.get(ctx.tenantId)!.name,timezone:"America/Argentina/Buenos_Aires"}}
 async listServices(ctx:Ctx){const b=this.business.get(ctx.tenantId)!;return [{id:b.serviceId,name:b.name==="Barbería A"?"Corte A":"Consulta B",duration:30,price:"ARS 5000"}]}
 async getAvailability(ctx:Ctx,q:{serviceId:string;date:string;professionalId?:string}){
  const b=this.business.get(ctx.tenantId)!;
  if(q.serviceId!==b.serviceId)throw failure(404,"NOT_FOUND");
  if(q.professionalId&&q.professionalId!==b.professionalId)return [];
  return [first,second].map(startAt=>({startAt,endAt:new Date(Date.parse(startAt)+30*60_000).toISOString(),professionals:[{id:b.professionalId,name:"Profesional "+b.name}]}));
 }
 async listMyAppointments(ctx:Ctx){return (this.appointments.get(this.getKey(ctx))??[]).map(a=>({...a}));}
 async execute(ctx:Ctx,action:Action,operationId:string){
  this.calls++;const key=this.getKey(ctx)+":"+operationId;
  const existing=this.operations.get(key);if(existing)return {...existing};
  if(this.conflictNext){this.conflictNext=false;throw failure(409,"APPOINTMENT_CONFLICT")}
  const owned=this.appointments.get(this.getKey(ctx))??[];
  const b=this.business.get(ctx.tenantId)!;
  let a:AppointmentView;
  if(action.kind==="book")a={id:randomUUID(),serviceId:action.serviceId,professionalId:action.professionalId??b.professionalId,startAt:action.startAt,endAt:new Date(Date.parse(action.startAt)+30*60_000).toISOString(),customerName:action.customerName,status:"CONFIRMED"};
  else{
   const old=owned.find(a=>a.id===action.appointmentId);if(!old)throw failure(404,"NOT_FOUND");
   a=action.kind==="cancel"?{...old,status:"CANCELLED"}:{...old,startAt:action.startAt,endAt:new Date(Date.parse(action.startAt)+30*60_000).toISOString(),professionalId:action.professionalId??old.professionalId};
  }
  this.appointments.set(this.getKey(ctx),[...owned.filter(o=>o.id!==a.id),a]);
  this.operations.set(key,{...a});
  if(this.failAfterCommit){this.failAfterCommit=false;throw Error("interruption after commit")}
  return {...a};
 }
}
class FailLogStore extends ReceptionistStore{
 failNext=false;
 async finish(c:Claim,r:StoredResult,p:Pending|null,o:Offer|null,h:HistoryEntry[]){
  if(this.failNext&&"appointment" in r.body){this.failNext=false;throw Error("simulated log write failure")}
  return super.finish(c,r,p,o,h);
 }
}
let foreignId="";
describe("Recepcionista simulado HTTP / PostgreSQL",()=>{
 const oldSecret=env.jwtSecret,oldNodeEnv=env.nodeEnv,owners:string[]=[];
 const domain=new FakeDomain(),store=new FailLogStore();
 let server:Server,base:string,a:string,b:string;
 let slowResolve:(()=>void)|undefined;
 let slowStarted:(()=>void)|undefined;
 let modelCalls=0;
 const interpreter={interpret:async(c:InterpretationContext):Promise<unknown>=>{
  modelCalls++;
  if(c.message==="slow"){slowStarted?.();await new Promise<void>(resolve=>{slowResolve=resolve});return {kind:"services"}}
  if(c.message==="error")throw Error("provider");
  if(c.message==="inject")return {kind:"execute",action:{kind:"book"}};
  if(c.message==="services")return {kind:"services"};
  if(c.message==="appointments")return {kind:"appointments"};
  if(c.message==="foreign")return {kind:"propose",action:{kind:"cancel",appointmentId:foreignId}};
  if(c.message==="cancel")return {kind:"propose",action:{kind:"cancel",appointmentId:c.appointments[0]?.id}};
  if(c.message==="hours")return {kind:"availability",serviceId:c.services[0]!.id,date};
  if(c.message==="move")return {kind:"propose",action:{kind:"reschedule",appointmentId:c.appointments[0]?.id,startAt:second}};
  if(c.message==="invent")return {kind:"propose",action:{kind:"book",serviceId:c.services[0]!.id,startAt:first,customerName:"Inventado"}};
  if(c.message.includes("Ana")||c.message.includes("18"))return {kind:"propose",action:{kind:"book",serviceId:c.services[0]!.id,startAt:first,customerName:"Ana"}};
  return {kind:"clarify",reason:"intent"};
 }};
 async function owner(name:string){
  return AppDataSource.transaction(async tx=>{
   const tenant=await new TenantRepository(tx).create(name,"sim-"+randomUUID(),"America/Argentina/Buenos_Aires");
   const user=await new UserRepository(tx.getRepository(User)).create(randomUUID()+"@example.test","clave-de-prueba-123",tenant.id);
   owners.push(tenant.id);domain.business.set(tenant.id,{name,serviceId:randomUUID(),professionalId:randomUUID()});
   return jwt.sign({sub:user.id},secret,{algorithm:"HS256",issuer:JWT_ISSUER,audience:JWT_AUDIENCE});
  });
 }
 async function request(token:string|undefined,input:unknown,baseUrl=base){
  const resp=await fetch(baseUrl+"/api/v1/admin/receptionist/simulate",{method:"POST",headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(input)});
  return {status:resp.status,body:await resp.json()};
 }
 function payload(customerRef:string,text:string,kind:"text"|"audio_transcript"="text",confidence?:number,messageId=randomUUID()){
  return {customerRef,phone:"+5491100000000",messageId,input:{kind,text,...(confidence===undefined?{}:{confidence})}};
 }
 async function msg(token:string,customer:string,text:string,kind:"text"|"audio_transcript"="text",confidence?:number){return request(token,payload(customer,text,kind,confidence));}
 const start=async(app:ReturnType<typeof createApp>)=>{
  const s=app.listen(0);await new Promise<void>(resolve=>s.once("listening",resolve));
  return {server:s,base:"http://127.0.0.1:"+(s.address() as AddressInfo).port};
 };
 beforeAll(async()=>{
  env.jwtSecret=secret;env.nodeEnv="test";
  AppDataSource.setOptions({migrations:[]});
  await AppDataSource.initialize();a=await owner("Barbería A");b=await owner("Clínica B");
  const s=await start(createApp({receptionist:{domain,interpreter,store}}));server=s.server;base=s.base;
 });
 afterAll(async()=>{
  if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  if(AppDataSource.isInitialized){
   await AppDataSource.query("DELETE FROM receptionist_events WHERE conversation_id IN (SELECT id FROM receptionist_conversations WHERE tenant_id=ANY($1::uuid[]))",[owners]);
   await AppDataSource.query("DELETE FROM receptionist_conversations WHERE tenant_id=ANY($1::uuid[])",[owners]);
   await AppDataSource.query("DELETE FROM users WHERE tenant_id=ANY($1::uuid[])",[owners]);
   await AppDataSource.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])",[owners]);
   await AppDataSource.destroy();
  }
  env.jwtSecret=oldSecret;env.nodeEnv=oldNodeEnv;
 });
 it("deshabilitado por defecto y producción, autenticado, valida identidad y tenant",async()=>{
  const tokenless=await request(undefined,payload("x","services"));expect(tokenless.status).toBe(401);
  expect((await request(a,{...payload("a","services"),tenantId:"other"})).status).toBe(400);
  for(const production of [false,true]){
   env.nodeEnv=production?"production":"test";
   const isolated=await start(createApp(production?{receptionist:{domain,interpreter,store}}:{}));
   try{expect((await request(a,payload("x","services"),isolated.base)).status).toBe(404)}
   finally{isolated.server.closeAllConnections();await new Promise<void>(resolve=>isolated.server.close(()=>resolve()));env.nodeEnv="test";}
  }
  const r=await msg(a,"same","services");expect(r.body.text).toContain("Corte A");expect(r.body.text).not.toContain("Consulta B");expect(r.body.audioText).toBe(r.body.text);
  expect((await request(a,{...payload("same","services"),phone:"+5491100000001"})).body.error.code).toBe("CUSTOMER_IDENTITY_CONFLICT");
  expect((await msg(b,"same","services")).body.text).toContain("Consulta B");
 });
 it("ofrece antes de proponer, deduplica y no ejecuta sin confirmación explícita",async()=>{
  const customer="book";
  const direct=await msg(a,customer,"Me llamo Ana, quiero reservar");expect(direct.status).toBe(200);expect(direct.body.pending).toBeNull();expect(direct.body.text).toContain("Horarios disponibles");
  expect(domain.calls).toBe(0);
  const offered=await msg(a,customer,"invent");expect(offered.body.pending).toBeNull();expect(offered.body.text).toContain("nombre");
  const proposal=await msg(a,customer,"Ana elijo el primero");expect(proposal.body.pending.action.kind).toBe("book");
  expect(domain.calls).toBe(0);
  const low=await msg(a,customer,"confirmo","audio_transcript",.4);expect(low.body.pending).toBeNull();expect(domain.calls).toBe(0);
  expect((await msg(a,customer,"confirmo")).body.text).toContain("No hay ninguna");
  await msg(a,customer,"hours");await msg(a,customer,"Ana quiero el primero");
  const ambiguous=await msg(a,customer,"sí pero a las 18");expect(ambiguous.body.pending).not.toBeNull();expect(domain.calls).toBe(0);
  const confirmation=payload(customer,"confirmo","audio_transcript",.95);
  const result=await request(a,confirmation);expect(result.status).toBe(200);expect(result.body.appointment.status).toBe("CONFIRMED");expect(result.body.audioText).toBe(result.body.text);
  foreignId=result.body.appointment.id;
  expect(domain.calls).toBe(1);
  const repeat=await request(a,confirmation);expect(repeat).toEqual(result);expect(domain.calls).toBe(1);
  expect((await request(a,{...confirmation,input:{kind:"text",text:"confirmo"}})).body.error.code).toBe("MESSAGE_ID_CONFLICT");
  expect((await msg(b,customer,"foreign")).body.pending).toBeNull();expect((await msg(a,"other","foreign")).body.pending).toBeNull();
  expect((await msg(a,"other","appointments")).body.text).toContain("No encontré");
 });
 it("reprograma y cancela con turno propio, sin perder el original si hay conflicto",async()=>{
  const customer="book";
  const old=(await msg(a,customer,"appointments")).body.text;expect(old).toContain("Corte A");
  await msg(a,customer,"hours");const p=await msg(a,customer,"move");expect(p.body.pending.action.kind).toBe("reschedule");
  domain.conflictNext=true;
  const failed=await msg(a,customer,"confirmo");expect(failed.body.appointment).toBeUndefined();expect(failed.body.text).toContain("No pude");
  expect((await msg(a,customer,"appointments")).body.text).toBe(old);
  await msg(a,customer,"hours");await msg(a,customer,"move");
  const moved=await msg(a,customer,"confirmo");expect(moved.body.appointment.startAt).toBe(second);
  const cancel=await msg(a,customer,"cancel","audio_transcript",.96);expect(cancel.body.pending.action.kind).toBe("cancel");
  const cancelled=await msg(a,customer,"sí, confirmo");expect(cancelled.body.appointment.status).toBe("CANCELLED");
 });
 it("audio sin confianza permite consultar y proponer, pero exige confirmación escrita",async()=>{
  const voiceOwner=await owner("Barbería A");
  const customer="unscored";const before=domain.calls;
  expect((await msg(voiceOwner,customer,"services","audio_transcript")).body.text).toContain("Corte A");
  const offer=await msg(voiceOwner,customer,"hours","audio_transcript");expect(offer.body.text).toContain("Horarios disponibles");
  const proposal=await msg(voiceOwner,customer,"Ana quiero reservar","audio_transcript");expect(proposal.body.pending.action.kind).toBe("book");
  expect(proposal.body.text).toContain("Confirmá por texto");
  expect(domain.calls).toBe(before);
  const unscored=await msg(voiceOwner,customer,"confirmo","audio_transcript");expect(unscored.body.pending.operationId).toBe(proposal.body.pending.operationId);
  expect(unscored.body.text).toContain("escribí «confirmo» por texto");expect(domain.calls).toBe(before);
  const confirmed=await msg(voiceOwner,customer,"confirmo");expect(confirmed.status).toBe(200);expect(confirmed.body.appointment?.status).toBe("CONFIRMED");expect(domain.calls).toBe(before+1);
 });
 it("recupera el mismo mensaje tras commit o fallo de log y bloquea otros eventos",async()=>{
  const recoveryOwner=await owner("Barbería A");
  for(const [index,failLog] of [false,true].entries()){
   const customer="recover-"+index;await msg(recoveryOwner,customer,"hours");const proposal=await msg(recoveryOwner,customer,"Ana quiero reservar");
   const operationId=proposal.body.pending.operationId;const confirmation=payload(customer,"confirmo");
   const before=domain.operations.size;
   if(failLog)store.failNext=true;else domain.failAfterCommit=true;
   const failed=await request(recoveryOwner,confirmation);expect(failed.status).toBe(503);expect(domain.operations.size).toBe(before+1);
   expect((await msg(recoveryOwner,customer,"services")).body.error.code).toBe("CONFIRMATION_RECOVERY_REQUIRED");
   const recovered=await request(recoveryOwner,confirmation);expect(recovered.status).toBe(200);expect(recovered.body.appointment.id).toBeTruthy();
   expect(domain.operations.size).toBe(before+1);expect([...domain.operations.keys()].some(k=>k.endsWith(operationId))).toBe(true);
   expect(await request(recoveryOwner,confirmation)).toEqual(recovered);
  }
 });
 it("modelo no escribe, error cacheado, y simultaneidad no sobrescribe",async()=>{
  const customer="slow";const started=new Promise<void>(r=>{slowStarted=r});
  const pendingPayload=payload(customer,"slow");const pending=request(b,pendingPayload);await started;
  try{expect((await msg(b,customer,"services")).body.error.code).toBe("CONVERSATION_BUSY")}
  finally{slowResolve?.();}
  const complete=await pending;expect(complete.status).toBe(200);const calls=modelCalls;
  expect(await request(b,pendingPayload)).toEqual(complete);expect(modelCalls).toBe(calls);
  const injection=await msg(b,customer,"inject");expect(injection.status).toBe(503);
  const errorPayload=payload(customer,"error");const broken=await request(b,errorPayload);expect(broken.status).toBe(503);
  const after=modelCalls;expect(await request(b,errorPayload)).toEqual(broken);expect(modelCalls).toBe(after);
 });
 it("un lease vencido de lectura no permite que una respuesta antigua sobrescriba el evento nuevo",async()=>{
  const customer="expired";
  const started=new Promise<void>(r=>{slowStarted=r});
  const old=payload(customer,"slow");const pending=request(b,old);await started;
  try{
   await AppDataSource.query("UPDATE receptionist_conversations SET active_until=clock_timestamp()-interval '1 second' WHERE customer_key=$1 AND channel='simulator'",[customer]);
   const newer=await msg(b,customer,"services");
   expect(newer.status).toBe(200);expect(newer.body.version).toBe(2);
  }finally{slowResolve?.();}
  const superseded=await pending;
  expect(superseded.status).toBe(409);expect(superseded.body.error.code).toBe("MESSAGE_SUPERSEDED");
  expect(await request(b,old)).toEqual(superseded);
 });

});
