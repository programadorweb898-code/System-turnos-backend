import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {Server} from "node:http";
import {AddressInfo} from "node:net";
import {AppDataSource} from "../../database/data-source.js";
import {env} from "../../config/env.js";
import {createApp} from "../../app.js";
import {ReceptionistBookingService} from "./receptionist.booking.service.js";
import type {ReceptionistInterpreter} from "./receptionist.conversation.types.js";

describe("Recepcionista integrado con el motor real de reservas (PostgreSQL)",()=>{
 const day="2099-10-01";
 const first=day+"T12:00:00.000Z";
 const second=day+"T13:00:00.000Z";
 const tenants:string[]=[];
 let server:Server,base:string,token:string;
 let oldSecret:string;
 let foreignAppointment="";
 const interpreter:ReceptionistInterpreter={async interpret(c){
   const service=c.services[0];
   if(c.message==="futuro")return {kind:"availability",serviceId:service.id,date:day};
   if(c.message==="Me llamo Ana, primer horario")return {kind:"propose",action:{kind:"book",serviceId:service.id,startAt:first,customerName:"Ana"}};
   if(c.message==="Me llamo Bruno, primer horario")return {kind:"propose",action:{kind:"book",serviceId:service.id,startAt:first,customerName:"Bruno"}};
   if(c.message==="mis turnos")return {kind:"appointments"};
   if(c.message==="quiero reprogramar a las 10")return {kind:"propose",action:{kind:"reschedule",appointmentId:c.appointments[0].id,startAt:second}};
   if(c.message==="quiero cancelar")return {kind:"propose",action:{kind:"cancel",appointmentId:c.appointments[0].id}};
   if(c.message==="otro turno ajeno")return {kind:"propose",action:{kind:"cancel",appointmentId:foreignAppointment}};
   return {kind:"clarify",reason:"intent"};
 }};
 beforeAll(async()=>{
  oldSecret=env.jwtSecret;env.jwtSecret="recepcionista-integration-test-"+randomUUID()+"-local-only";
  AppDataSource.setOptions({migrations:[]});
  await AppDataSource.initialize();
  server=createApp({receptionist:{domain:new ReceptionistBookingService(),interpreter}}).listen(0,"127.0.0.1");
  await once(server,"listening");base="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/v1";
 });
 afterAll(async()=>{
  if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  try{
   if(AppDataSource.isInitialized&&tenants.length){
    for(const table of ["receptionist_events","receptionist_conversations","receptionist_operations","receptionist_appointment_owners","appointment_changes","appointments","professional_services","blocked_times","business_hours","services","employees","users","tenants"]){
     if(table==="receptionist_events")await AppDataSource.query("DELETE FROM receptionist_events WHERE conversation_id IN (SELECT id FROM receptionist_conversations WHERE tenant_id=ANY($1::uuid[]))",[tenants]);
     else await AppDataSource.query("DELETE FROM "+table+" WHERE "+(table==="tenants"?"id":"tenant_id")+"=ANY($1::uuid[])",[tenants]);
    }
   }
  }finally{if(AppDataSource.isInitialized)await AppDataSource.destroy();env.jwtSecret=oldSecret;}
 });
 async function request(path:string,method="GET",data?:unknown,expected=200,authorization:string|null=token){
  const headers:Record<string,string>={"content-type":"application/json"};
  if(authorization)headers.authorization="Bearer "+authorization;
  const res=await fetch(base+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)});
  const body=await res.json();expect(res.status).toBe(expected);return body;
 }
 const post=(p:string,d:unknown,expected=200,authorization:string|null=token)=>request(p,"POST",d,expected,authorization);
 async function setup(name:string){
  const suffix=randomUUID().slice(0,8),email="recepcion-"+suffix+"@example.invalid",password="TestRecepcionista-12345";
  const r=await post("/auth/register",{businessName:name,email,password,timezone:"America/Argentina/Buenos_Aires"},201,null);
  tenants.push(r.business.id);
  const login=await post("/auth/login",{email,password},200,null);token=login.accessToken;
  const service=await post("/admin/configuration/services",{name:"Corte",duration:30},201);
  const pro=await post("/admin/configuration/professionals",{name:"Profesional de prueba"},201);
  await request("/admin/configuration/professionals/"+pro.id+"/services","PUT",{serviceIds:[service.id]});
  await post("/admin/configuration/business-hours",{dayOfWeek:new Date(day+"T00:00:00Z").getUTCDay(),startTime:"09:00",endTime:"17:00"},201);
  await post("/admin/tenant/publication",{});
  return {id:r.business.id,token};
 }
 const ana={customerRef:"qa-ana",phone:"+5491100000011"};
 const bruno={customerRef:"qa-bruno",phone:"+5491100000012"};
 async function sim(c:typeof ana,text:string,opts:{kind?:"text"|"audio_transcript";confidence?:number;id?:string;auth?:string;status?:number}={}){
  const kind=opts.kind??"text",messageId=opts.id??randomUUID();
  const response=await post("/admin/receptionist/simulate",{...c,messageId,input:{kind,text,...(opts.confidence===undefined?{}:{confidence:opts.confidence})}},opts.status??200,opts.auth??token);
  if((opts.status??200)===200)expect(response.audioText).toBe(response.text);
  return response;
 }
 async function count(id:string){
  return Number((await AppDataSource.query("SELECT count(*)::int AS n FROM appointments WHERE tenant_id=$1",[id]))[0].n);
 }
 it("confirma sólo propuesta propia: texto y audio, mensaje repetido, competencia por horario, reprograma y cancela",async()=>{
  const a=await setup("Barbería QA"),b=await setup("Otro negocio QA");token=a.token;
  const offered=await sim(ana,"futuro");expect(offered.text).toMatch(/09:00|9:00/);await sim(bruno,"futuro");
  const pA=await sim(ana,"Me llamo Ana, primer horario"),pB=await sim(bruno,"Me llamo Bruno, primer horario");
  expect(pA.pending).toBeTruthy();expect(pB.pending).toBeTruthy();expect(await count(a.id)).toBe(0);
  const unclear=await sim(ana,"confirmo",{kind:"audio_transcript",confidence:.63});expect(await count(a.id)).toBe(0);
  if(!unclear.pending){await sim(ana,"futuro");expect((await sim(ana,"Me llamo Ana, primer horario")).pending).toBeTruthy();}
  const messageId=randomUUID();
  const yes=await sim(ana,"confirmo",{kind:"audio_transcript",confidence:.95,id:messageId});
  expect(yes.appointment).toBeTruthy();foreignAppointment=yes.appointment.id;expect(await count(a.id)).toBe(1);
  expect(await sim(ana,"confirmo",{kind:"audio_transcript",confidence:.95,id:messageId})).toEqual(yes);
  await sim(ana,"contenido distinto",{id:messageId,status:409});expect(await count(a.id)).toBe(1);
  const conflict=await sim(bruno,"confirmo");expect(conflict.appointment).toBeUndefined();expect(await count(a.id)).toBe(1);
  expect((await sim(bruno,"mis turnos")).text).toContain("No encontré turnos propios");
  expect((await sim(bruno,"otro turno ajeno")).pending).toBeNull();
  expect((await sim(ana,"mis turnos",{auth:b.token})).text).toContain("No encontré turnos propios");
  expect(await count(b.id)).toBe(0);
  await sim(ana,"futuro");expect((await sim(ana,"quiero reprogramar a las 10")).pending).toBeTruthy();
  const moved=await sim(ana,"confirmo");expect(moved.appointment).toMatchObject({id:foreignAppointment,startAt:second});
  expect((await sim(ana,"quiero cancelar")).pending).toBeTruthy();
  const cancelled=await sim(ana,"confirmo");expect(cancelled.appointment).toMatchObject({id:foreignAppointment,status:"CANCELLED"});
  expect(await count(a.id)).toBe(1);
 },30000);
});
