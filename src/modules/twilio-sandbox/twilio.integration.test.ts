import {createHmac,randomUUID} from "node:crypto";
import {AddressInfo} from "node:net";
import {Server} from "node:http";
import {createApp} from "../../app.js";
import {AppDataSource} from "../../database/data-source.js";
import {readTwilioSandboxConfig,sandboxPath,type TwilioSandboxConfig} from "./twilio.config.js";
import {TwilioSandboxWorker} from "./twilio.worker.js";
import {TwilioSandboxSender,TwilioSendError} from "./twilio.transport.js";
import type {Pending} from "../receptionist/receptionist.conversation.types.js";
import type {StoredResult} from "../receptionist/receptionist.conversation.store.js";

const sid=(n:number)=>"SM"+n.toString(16).padStart(32,"0");
const config:TwilioSandboxConfig={tenantId:randomUUID(),accountSid:"AC"+"a".repeat(32),authToken:"dummy-test-token-only",sandboxNumber:"whatsapp:+14155238886",allowedSender:"whatsapp:+5491100000000",webhookUrl:"https://example.invalid"+sandboxPath};
const signature=(p:Record<string,string>,url=config.webhookUrl)=>createHmac("sha1",config.authToken).update(url+Object.keys(p).sort().map(k=>k+p[k]).join("")).digest("base64");
const payload=(n:number,body="Hola")=>({AccountSid:config.accountSid,MessageSid:sid(n),SmsSid:sid(n),From:config.allowedSender,To:config.sandboxNumber,Body:body,NumMedia:"0",SmsStatus:"received"});
const proposal:Pending={operationId:randomUUID(),action:{kind:"cancel",appointmentId:randomUUID()},confirmationText:"Confirmar",timezone:"UTC"};
const mockResult=(pending:Pending|null=null):StoredResult=>({status:200,body:{text:"Respuesta ficticia",audioText:"Respuesta ficticia",pending,messageId:"test",conversationId:"test",version:1}});

describe("Twilio Sandbox HTTP y cola durable",()=>{
 const process=jest.fn(async(_ctx:unknown,_id:string,_input:unknown)=>mockResult());
 const send=jest.fn(async(_text:string)=>sid(999));
 const transcribe=jest.fn(async(_sid:string,_path:string)=>"Quiero un turno");
 const worker=new TwilioSandboxWorker(config,{process},{send},{transcribe});
 let server:Server,url:string;
 async function post(p:Record<string,string>,sign=signature(p),suffix=""){
  return fetch(url+suffix,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded","x-twilio-signature":sign,"x-forwarded-host":"untrusted.invalid","x-forwarded-proto":"http"},body:new URLSearchParams(p)});
 }
 async function rows(){return AppDataSource.query("SELECT * FROM twilio_sandbox_inbox WHERE tenant_id=$1 ORDER BY seq",[config.tenantId]);}
 beforeAll(async()=>{
  AppDataSource.setOptions({migrations:[]});await AppDataSource.initialize();
  await AppDataSource.query("INSERT INTO tenants(id,name,slug,timezone,status) VALUES($1,'Negocio ficticio',$2,'UTC','published')",[config.tenantId,"twilio-test-"+config.tenantId]);
  server=createApp({twilioSandbox:config}).listen(0);await new Promise<void>(r=>server.once("listening",r));url="http://127.0.0.1:"+(server.address() as AddressInfo).port+sandboxPath;
 });
 beforeEach(()=>{process.mockReset().mockResolvedValue(mockResult());send.mockReset().mockResolvedValue(sid(999));transcribe.mockReset().mockResolvedValue("Quiero un turno");});
 afterEach(async()=>{await AppDataSource.query("DELETE FROM twilio_sandbox_inbox WHERE tenant_id=$1",[config.tenantId]);});
 afterAll(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));if(AppDataSource.isInitialized){await AppDataSource.query("DELETE FROM tenants WHERE id=$1",[config.tenantId]);await AppDataSource.destroy();}});
 it("valida URL fija y firma de todos los parámetros; encola antes de ACK y deduplica concurrente",async()=>{
  const p={...payload(1),NewParameter:"¡Qué tal!",tenantId:randomUUID()};
  expect((await post(p,signature(p,"https://wrong.invalid"+sandboxPath))).status).toBe(401);
  expect((await post({...p,Body:"alterado"},signature(p))).status).toBe(401);
  expect((await post(p,signature(p),"?spoof=1")).status).toBe(400);
  const result=await Promise.all([post(p),post(p)]);expect(result.map(r=>r.status)).toEqual([200,200]);expect(await result[0].text()).toContain("<Response></Response>");
  expect(await rows()).toHaveLength(1);expect(process).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();
  await Promise.all([worker.runOnce(),worker.runOnce()]);expect(process).toHaveBeenCalledTimes(1);
  expect(process.mock.calls[0][0]).toEqual({tenantId:config.tenantId,channel:"whatsapp",phone:"+5491100000000",customerKey:`twilio-sandbox:${config.accountSid}:+5491100000000`});
  await worker.runOnce();expect(send).toHaveBeenCalledTimes(1);expect((await rows())[0].state).toBe("sent");
 });
 it("ignora cuentas, destinos, remitentes y callbacks no autorizados aun firmados",async()=>{
  for(const p of [{...payload(2),AccountSid:"AC"+"b".repeat(32)},{...payload(2),To:"whatsapp:+5491111111111"},{...payload(2),From:"whatsapp:+5491111111111"},{...payload(2),MessageStatus:"delivered"}])expect((await post(p)).status).toBe(200);
  expect(await rows()).toHaveLength(0);
 });
 it("exige confirmación de propuesta enviada con código, deduplica confirmación",async()=>{
  process.mockResolvedValueOnce(mockResult(proposal));await post(payload(3));await worker.runOnce();await worker.runOnce();
  const code=(await rows())[0].proposal_code;expect(send.mock.calls[0][0]).toContain("confirmo "+code);
  await post(payload(4,"confirmo"));await worker.runOnce();await worker.runOnce();expect(process).toHaveBeenCalledTimes(1);
  await Promise.all([post(payload(5,"confirmo "+code)),post(payload(5,"confirmo "+code))]);await worker.runOnce();await worker.runOnce();
  expect(process).toHaveBeenCalledTimes(2);expect(process.mock.calls[1][2]).toEqual({kind:"text",text:"confirmo"});
  await post(payload(6,"confirmo "+code));await worker.runOnce();await worker.runOnce();expect(process).toHaveBeenCalledTimes(2);
 });
 it("no realiza confirmación si propuesta no aceptada y no reintenta envío incierto",async()=>{
  process.mockResolvedValueOnce(mockResult(proposal));send.mockRejectedValueOnce(new TwilioSendError("uncertain"));
  await post(payload(7));await worker.runOnce();await worker.runOnce();const code=(await rows())[0].proposal_code;
  expect((await rows())[0].state).toBe("uncertain");expect(await worker.runOnce()).toBe(false);
  await post(payload(8,"confirmo "+code));await worker.runOnce();await worker.runOnce();expect(process).toHaveBeenCalledTimes(1);
 });
 it("audio restringido al recurso firmado, no inventa confianza y responde texto",async()=>{
  const path=`/2010-04-01/Accounts/${config.accountSid}/Messages/${sid(9)}/Media/ME${"b".repeat(32)}`;
  await post({...payload(9,""),NumMedia:"1",MediaContentType0:"audio/ogg",MediaUrl0:"https://api.twilio.com"+path});await worker.runOnce();await worker.runOnce();
  expect(transcribe).toHaveBeenCalledWith(sid(9),path);expect(process.mock.calls[0][2]).toEqual({kind:"audio_transcript",text:"Quiero un turno"});
  await post({...payload(10,""),NumMedia:"1",MediaContentType0:"audio/ogg",MediaUrl0:"https://attacker.invalid"+path});await worker.runOnce();await worker.runOnce();
  expect(transcribe).toHaveBeenCalledTimes(1);expect(process).toHaveBeenCalledTimes(1);expect(send.mock.calls[1][0]).toContain("Enviá el pedido por texto");
 });
});
describe("Twilio Sandbox transporte y opt-in",()=>{
 it("config desactivada en producción y por defecto",()=>{expect(readTwilioSandboxConfig({TWILIO_SANDBOX_ENABLED:"true"},"production")).toBeUndefined();expect(readTwilioSandboxConfig({})).toBeUndefined();expect(()=>readTwilioSandboxConfig({TWILIO_SANDBOX_ENABLED:"true"})).toThrow("Configuración Twilio Sandbox inválida");});
 it("REST fijo al allowlist y sin redirect; rechazos explícitos vs entrega incierta",async()=>{
  const request=jest.fn<ReturnType<typeof fetch>,Parameters<typeof fetch>>().mockResolvedValueOnce(new Response(JSON.stringify({sid:sid(99),account_sid:config.accountSid,to:config.allowedSender,from:config.sandboxNumber}),{status:201})).mockResolvedValueOnce(new Response(null,{status:429})).mockRejectedValueOnce(new Error("timeout"));
  const sender=new TwilioSandboxSender(config,request);expect(await sender.send("Hola")).toBe(sid(99));
  const [url,init]=request.mock.calls[0];expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`);expect(init?.redirect).toBe("error");expect((init?.body as URLSearchParams).get("To")).toBe(config.allowedSender);
  await expect(sender.send("Hola")).rejects.toMatchObject({kind:"retry"});await expect(sender.send("Hola")).rejects.toMatchObject({kind:"uncertain"});
 });
});
