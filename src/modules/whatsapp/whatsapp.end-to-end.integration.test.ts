import {createHash,createHmac,randomUUID} from "node:crypto";
import {once} from "node:events";
import {Server} from "node:http";
import {AddressInfo} from "node:net";
import {AppDataSource} from "../../database/data-source.js";
import {env} from "../../config/env.js";
import {createApp} from "../../app.js";
import {ReceptionistBookingService} from "../receptionist/receptionist.booking.service.js";
import {ReceptionistConversationService} from "../receptionist/receptionist.conversation.service.js";
import type {ReceptionistInterpreter} from "../receptionist/receptionist.conversation.types.js";
import {WhatsAppWorker} from "./whatsapp.worker.js";
import type {VerifiedWhatsAppAccount} from "./whatsapp.types.js";
import {WhatsAppAudioService} from "../whatsapp-audio/whatsapp-audio.service.js";

// Fixture local, 200 ms de silencio Ogg Opus mono. Nunca contiene voces reales.
const voice=Buffer.from("T2dnUwACAAAAAAAAAADND7o1AAAAAAsQu20BE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAM0PujUBAAAAHiQulAE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAzAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgmAAAAAAAAzQ+6NQIAAABhJmmLCw8REhISEhISEhISeAvkwTbsxY2MSUaZpCaweAfJcifhROpV8fDA1d3pUmB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOA=","base64");
const sha=createHash("sha256").update(voice).digest("base64");
const verifyToken="verify-token-solo-prueba",appSecret="app-secret-solo-prueba";
const day="2099-10-01",first=day+"T12:00:00.000Z";
const from="5491100000011";
const transcripts:Record<string,string>={"101":"futuro","102":"Me llamo Ana, primer horario","103":"confirmo"};
const responseAudio=()=>new Response(Uint8Array.from(voice),{headers:{"content-type":"audio/ogg"}});
describe("WhatsApp oficial simulado: webhook firmado, worker, audio y motor real PostgreSQL",()=>{
 let server:Server,base:string,token:string,oldSecret:string,oldNodeEnv:string,worker:WhatsAppWorker;
 const tenantIds:string[]=[];
 const accounts=new Map<string,VerifiedWhatsAppAccount>();
 const output:Array<{tenantId:string;recipient:string;text:string}>=[];
 const ttsInputs:string[]=[];
 const audioRecipients:string[]=[];
 let mediaId="",counter=0,failTts=false;
 let syntheticTimestamp=0;

 const interpreter:ReceptionistInterpreter={async interpret(c){
   const service=c.services[0];
   if(c.message==="futuro")return {kind:"availability",serviceId:service.id,date:day};
   if(c.message==="Me llamo Ana, primer horario")return {kind:"propose",action:{kind:"book",serviceId:service.id,startAt:first,customerName:"Ana"}};
   if(c.message==="mis turnos")return {kind:"appointments"};
   if(c.message==="quiero cancelar")return {kind:"propose",action:{kind:"cancel",appointmentId:c.appointments[0]?.id}};
   return {kind:"clarify",reason:"intent"};
 }};
 // No se utiliza fetch real en adaptadores externos, sólo Response sintética.
 const external:typeof fetch=async(url,init)=>{
  const u=new URL(String(url));
  if(u.hostname==="graph.facebook.com"){
   if(init?.method==="POST"&&u.pathname.endsWith("/media"))return Response.json({id:"900"});
   if(init?.method==="POST"&&u.pathname.endsWith("/messages")){
    const m=JSON.parse(String(init.body));audioRecipients.push(m.to);
    expect(m.audio.id).toBe("900");return Response.json({messages:[{id:"wamid.audio-"+(++counter)}]});
   }
   mediaId=u.pathname.split("/").at(-1)!;
   if(!transcripts[mediaId])throw Error("unexpected media");
   expect(u.searchParams.get("phone_number_id")).toBe("111111");
   return Response.json({messaging_product:"whatsapp",id:mediaId,mime_type:"audio/ogg",sha256:sha,file_size:voice.length,url:"https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid="+mediaId});
  }
  if(u.hostname==="lookaside.fbsbx.com")return responseAudio();
  if(u.hostname==="speech.example.invalid"&&u.pathname==="/v1/audio/transcriptions")return Response.json({text:transcripts[mediaId]});
  if(u.hostname==="speech.example.invalid"&&u.pathname==="/v1/audio/speech"){
    ttsInputs.push(JSON.parse(String(init?.body)).input);return failTts?new Response("",{status:503}):responseAudio();
  }
  throw Error("prohibido acceso externo en QA");
 };
 const resolveAccount=async(phoneNumberId:string)=>accounts.get(phoneNumberId);
 beforeAll(async()=>{
  oldSecret=env.jwtSecret;oldNodeEnv=env.nodeEnv;env.nodeEnv="test";env.jwtSecret="wa-integration-test-"+randomUUID()+"-local-only";
  AppDataSource.setOptions({migrations:[]});await AppDataSource.initialize();
  const conversation=new ReceptionistConversationService({domain:new ReceptionistBookingService(),interpreter});
  worker=new WhatsAppWorker({resolveAccount,conversation,
   sender:{async sendText(account,recipient,text){output.push({tenantId:account.tenantId,recipient,text});return {messageId:"wamid.text-"+(++counter)};}},
   audioFor:account=>new WhatsAppAudioService({metaAccessToken:account.accessToken,phoneNumberId:account.phoneNumberId,graphVersion:account.graphVersion,
    provider:{baseUrl:"https://speech.example.invalid/v1",apiKey:"speech-key-fake",sttModel:"stt-test",ttsModel:"tts-test",voice:"voice-test"}},external)
  });
  server=createApp({whatsapp:{verifyToken,appSecret,resolveAccount}}).listen(0,"127.0.0.1");
  await once(server,"listening");base="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/api/v1";
 });
 afterAll(async()=>{
  if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  try{
   if(AppDataSource.isInitialized&&tenantIds.length){
    for(const table of ["whatsapp_inbox","receptionist_events","receptionist_conversations","receptionist_operations","receptionist_appointment_owners","appointment_changes","appointments","professional_services","blocked_times","business_hours","services","employees","users","tenants"]){
     if(table==="receptionist_events")await AppDataSource.query("DELETE FROM receptionist_events WHERE conversation_id IN (SELECT id FROM receptionist_conversations WHERE tenant_id=ANY($1::uuid[]))",[tenantIds]);
     else await AppDataSource.query("DELETE FROM "+table+" WHERE "+(table==="tenants"?"id":"tenant_id")+"=ANY($1::uuid[])",[tenantIds]);
    }
   }
  }finally{if(AppDataSource.isInitialized)await AppDataSource.destroy();env.jwtSecret=oldSecret;env.nodeEnv=oldNodeEnv;}
 });
 async function request(path:string,method="GET",data?:unknown,expected=200,authorization:string|null=token){
  const headers:Record<string,string>={"content-type":"application/json"};
  if(authorization)headers.authorization="Bearer "+authorization;
  const res=await fetch(base+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)});
  const body=await res.json();expect(res.status).toBe(expected);return body;
 }
 const post=(p:string,d:unknown,expected=200,authorization:string|null=token)=>request(p,"POST",d,expected,authorization);
 async function setup(name:string,phoneNumberId:string,wabaId:string){
  const suffix=randomUUID().slice(0,8),email="whatsapp-"+suffix+"@example.invalid",password="WhatsApp-integracion-12345";
  const r=await post("/auth/register",{businessName:name,email,password,timezone:"America/Argentina/Buenos_Aires"},201,null);
  tenantIds.push(r.business.id);
  const login=await post("/auth/login",{email,password},200,null);token=login.accessToken;
  const service=await post("/admin/configuration/services",{name:"Corte",duration:30},201);
  const pro=await post("/admin/configuration/professionals",{name:"Profesional de prueba"},201);
  await request("/admin/configuration/professionals/"+pro.id+"/services","PUT",{serviceIds:[service.id]});
  await post("/admin/configuration/business-hours",{dayOfWeek:new Date(day+"T00:00:00Z").getUTCDay(),startTime:"09:00",endTime:"17:00"},201);
  await post("/admin/tenant/publication",{});
  const account:VerifiedWhatsAppAccount={tenantId:r.business.id,phoneNumberId,wabaId,accessToken:"test-only",graphVersion:"v27.0",verified:true};
  accounts.set(phoneNumberId,account);return account;
 }
 function payload(account:VerifiedWhatsAppAccount,id:string,input:{type:"text";text:{body:string}}|{type:"audio";audio:{id:string;mime_type:string;sha256:string}}){
  return {object:"whatsapp_business_account",entry:[{id:account.wabaId,changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:account.phoneNumberId},messages:[{from,id,timestamp:String(syntheticTimestamp=Math.max(syntheticTimestamp+1,Math.floor(Date.now()/1000)+1)),...input}]}}]}]};
 }
 async function signed(data:unknown,valid=true){
  // Espacios intencionales comprueban que el router recibe los bytes originales.
  const raw=JSON.stringify(data,null,2),signature="sha256="+createHmac("sha256",valid?appSecret:"wrong-test-secret").update(raw).digest("hex");
  return fetch(base+"/webhooks/whatsapp",{method:"POST",headers:{"content-type":"application/json","x-hub-signature-256":signature},body:raw});
 }
 const textInput=(body:string)=>({type:"text" as const,text:{body}});
 const voiceInput=(id:string)=>({type:"audio" as const,audio:{id,mime_type:"audio/ogg",sha256:sha}});
 async function drain(){for(let i=0;i<20;i++){if(!await worker.runOnce())return;}throw Error("cola no drenó");}
 async function count(tenantId:string){return Number((await AppDataSource.query("SELECT count(*)::int AS n FROM appointments WHERE tenant_id=$1",[tenantId]))[0].n);}
 it("consulta y propone por nota de voz; confirma por texto, reserva una vez y aísla tenants; fallback TTS",async()=>{
  const a=await setup("Barbería Whatsapp QA","111111","222222"),b=await setup("Negocio Whatsapp QA","333333","444444");
  const challenge=await fetch(base+"/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token="+verifyToken+"&hub.challenge=challenge123");expect(challenge.status).toBe(200);expect(await challenge.text()).toBe("challenge123");
  const query=payload(a,"wamid.in-a1",voiceInput("101"));
  expect((await signed(query,false)).status).toBeGreaterThanOrEqual(400);
  expect((await signed(query)).status).toBe(200);expect(output.length).toBe(0);
  await drain();expect(output.at(-1)?.text).toContain("Horarios disponibles");expect(ttsInputs.at(-1)).toContain("Horarios disponibles");expect(audioRecipients).toEqual(["+"+from]);
  expect((await signed(payload(a,"wamid.in-a2",voiceInput("102")))).status).toBe(200);await drain();expect(output.at(-1)?.text).toContain("Confirmá por texto");expect(await count(a.tenantId)).toBe(0);
  failTts=true;
  expect((await signed(payload(a,"wamid.in-a3",voiceInput("103")))).status).toBe(200);await drain();expect(output.at(-1)?.text).toContain("escribí «confirmo» por texto");expect(await count(a.tenantId)).toBe(0);expect(audioRecipients.length).toBe(2);
  const confirmation=payload(a,"wamid.in-a4",textInput("confirmo"));
  expect((await signed(confirmation)).status).toBe(200);await drain();expect(output.at(-1)?.text).toContain("Turno reservado");expect(await count(a.tenantId)).toBe(1);
  const sentCount=output.length;expect((await signed(confirmation)).status).toBe(200);await drain();expect(output.length).toBe(sentCount);expect(await count(a.tenantId)).toBe(1);
  expect((await signed(payload(b,"wamid.in-b1",textInput("mis turnos")))).status).toBe(200);await drain();expect(output.at(-1)).toMatchObject({tenantId:b.tenantId});expect(output.at(-1)?.text).toContain("No encontré turnos propios");expect(await count(b.tenantId)).toBe(0);
  expect((await signed(payload(a,"wamid.in-a5",textInput("quiero cancelar")))).status).toBe(200);await drain();expect(output.at(-1)?.text).toContain("Cancelar");
  expect((await signed(payload(a,"wamid.in-a6",textInput("confirmo")))).status).toBe(200);await drain();expect(output.at(-1)?.text).toContain("Turno cancelado");
  expect((await AppDataSource.query("SELECT status FROM appointments WHERE tenant_id=$1",[a.tenantId]))[0].status).toBe("CANCELLED");
  expect(await count(a.tenantId)).toBe(1);
 },30000);
});
