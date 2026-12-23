import express from "express";
import {createHmac,randomUUID} from "node:crypto";
import {AddressInfo} from "node:net";
import {Server} from "node:http";
import {AppDataSource} from "../../database/data-source.js";
import {createWhatsAppWebhookRouter} from "./whatsapp.routes.js";
import {WhatsAppStore} from "./whatsapp.store.js";
import {WhatsAppWorker} from "./whatsapp.worker.js";
import {WhatsAppSendError} from "./whatsapp.sender.js";
import {whatsappMessageId} from "./whatsapp.webhook.js";
import type {StoredResult} from "../receptionist/receptionist.conversation.store.js";
import type {VerifiedWhatsAppAccount,WhatsAppAudioAdapter} from "./whatsapp.types.js";

describe("Webhook WhatsApp y cola durable (HTTP + PostgreSQL)",()=>{
  const tenantId=randomUUID();
  const account:VerifiedWhatsAppAccount={tenantId,phoneNumberId:"1234",wabaId:"9876",accessToken:"token-ficticio",graphVersion:"v23.0",verified:true};
  const resolveAccount=jest.fn(async (id:string)=>id===account.phoneNumberId?account:undefined);
  const secret="secreto-ficticio-para-hmac",verifyToken="challenge-ficticio";
  const sender="5491100000000",other="5491100000001";
  const store=new WhatsAppStore();
  const process=jest.fn(async (_ctx:unknown,_id:string,_input:unknown):Promise<StoredResult>=>({status:200,body:{text:"Respuesta ficticia",audioText:"Respuesta ficticia",pending:null,messageId:"ficticio",conversationId:"ficticio",version:1}}));
  const sendText=jest.fn(async (_account:VerifiedWhatsAppAccount,_recipient:string,_text:string)=>({messageId:"wamid.out-ficticio"}));
  let audio:WhatsAppAudioAdapter|undefined;
  const worker=new WhatsAppWorker({resolveAccount,store,conversation:{process},sender:{sendText},audioFor:()=>audio});
  let server:Server,base:string;

  const msg=(id:string,text="Hola",from=sender,ts=String(Math.floor(Date.now()/1000)))=>({from,id:"wamid."+id,timestamp:ts,type:"text",text:{body:text}});
  const event=(messages:unknown[],phone=account.phoneNumberId,waba=account.wabaId)=>({
    object:"whatsapp_business_account",entry:[{id:waba,changes:[{field:"messages",value:{
      messaging_product:"whatsapp",metadata:{phone_number_id:phone},messages,tenantId:randomUUID()
    }}]}]
  });
  const audioMsg=(id:string)=>({from:sender,id:"wamid."+id,timestamp:String(Math.floor(Date.now()/1000)),type:"audio",audio:{id:"5678",mime_type:"audio/ogg"}});
  async function post(payload:unknown,signature?:string){
    const raw=typeof payload==="string"?payload:JSON.stringify(payload);
    const signed="sha256="+createHmac("sha256",secret).update(raw).digest("hex");
    return fetch(base,{method:"POST",headers:{"content-type":"application/json","x-hub-signature-256":signature??signed},body:raw});
  }
  async function rows(){return AppDataSource.query("SELECT * FROM whatsapp_inbox WHERE tenant_id=$1 ORDER BY seq",[tenantId]);}
  async function forceRetry(){await AppDataSource.query("UPDATE whatsapp_inbox SET next_attempt_at=now() WHERE tenant_id=$1",[tenantId]);}
  beforeAll(async()=>{
    AppDataSource.setOptions({migrations:[]});
    await AppDataSource.initialize();
    await AppDataSource.query("INSERT INTO tenants(id,name,slug,timezone,status) VALUES($1,'Negocio ficticio',$2,'UTC','published')",[tenantId,"whatsapp-test-"+tenantId]);
    const app=express();
    app.use("/hook",createWhatsAppWebhookRouter({verifyToken,appSecret:secret,resolveAccount,store}));
    app.use(express.json());
    server=app.listen(0);
    await new Promise<void>(r=>server.once("listening",r));
    base="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/hook";
  });
  beforeEach(()=>{
    process.mockReset().mockResolvedValue({status:200,body:{text:"Respuesta ficticia",audioText:"Respuesta ficticia",pending:null,messageId:"ficticio",conversationId:"ficticio",version:1}});
    sendText.mockReset().mockResolvedValue({messageId:"wamid.out-ficticio"});
    audio=undefined;
  });
  afterEach(async()=>{await AppDataSource.query("DELETE FROM whatsapp_inbox WHERE tenant_id=$1",[tenantId]);});
  afterAll(async()=>{
    if(server){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
    if(AppDataSource.isInitialized){await AppDataSource.query("DELETE FROM tenants WHERE id=$1",[tenantId]);await AppDataSource.destroy();}
  });

  it("challenge, firma sobre bytes exactos, rechazo de fraude e ingreso durable sin IA antes del ACK",async()=>{
    const challenge=await fetch(base+"?hub.mode=subscribe&hub.verify_token="+verifyToken+"&hub.challenge=123");
    expect(challenge.status).toBe(200);expect(await challenge.text()).toBe("123");
    expect((await fetch(base+"?hub.mode=subscribe&hub.verify_token=incorrecto&hub.challenge=123")).status).toBe(403);
    const payload=JSON.stringify(event([msg("a")]));
    const sign="sha256="+createHmac("sha256",secret).update(payload).digest("hex");
    expect((await post(payload+" ",sign)).status).toBe(401);
    expect(await rows()).toHaveLength(0);
    expect((await post(payload,sign)).status).toBe(200);
    expect((await post(payload,sign)).status).toBe(200);
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({tenant_id:tenantId,sender,state:"pending",id:whatsappMessageId(tenantId,account.phoneNumberId,sender,"wamid.a")});
    expect(process).not.toHaveBeenCalled();expect(sendText).not.toHaveBeenCalled();
  });

  it("ignora número/WABA no verificados, status, eventos ajenos, identidad inválida y tipo desconocido",async()=>{
    for(const payload of [
      event([msg("outside")],"000"),event([msg("bad-waba")],account.phoneNumberId,"111"),
      {object:"whatsapp_business_account",entry:[{id:account.wabaId,changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:account.phoneNumberId},statuses:[{id:"wamid.out"}]}}]}]},
      event([msg("bad-from","hola","+5491100000000"),{...msg("image"),type:"image"}]),
      {object:"page",entry:[]}
    ])expect((await post(payload)).status).toBe(200);
    expect(await rows()).toHaveLength(0);
    expect(await worker.runOnce()).toBe(false);
  });

  it("si no hay persistencia responde 503 y Meta puede reintentar el mismo evento",async()=>{
    const spy=jest.spyOn(store,"enqueue").mockRejectedValueOnce(new Error("fallo QA"));
    expect((await post(event([msg("retry-ingress")]))).status).toBe(503);
    spy.mockRestore();
    expect(await rows()).toHaveLength(0);
    expect((await post(event([msg("retry-ingress")]))).status).toBe(200);
    expect(await rows()).toHaveLength(1);
  });

  it("contexto legítimo, UUID estable, proceso y envío separados, entregas concurrentes sin duplicar",async()=>{
    await post(event([msg("one","Consultar turnos")]));
    const runs=await Promise.all([worker.runOnce(),worker.runOnce()]);
    // Con dos workers, el segundo podría tomar la fase siguiente si el
    // primero ya terminó; nunca reclama dos veces la misma fase.
    expect(runs.some(Boolean)).toBe(true);
    while(await worker.runOnce()){}
    expect(process).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledWith({tenantId,channel:"whatsapp",customerKey:sender,phone:"+"+sender},
      whatsappMessageId(tenantId,account.phoneNumberId,sender,"wamid.one"),{kind:"text",text:"Consultar turnos"});
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(account,sender,"Asistente virtual del negocio: Respuesta ficticia");
    expect((await rows())[0]).toMatchObject({state:"sent",audio_state:"none",outbound_wamid:"wamid.out-ficticio"});
    await post(event([msg("one","Consultar turnos")]));
    expect(await worker.runOnce()).toBe(false);
  });

  it("reintenta proceso transitorio con mismo UUID, envío 429 sin volver a procesar",async()=>{
    process.mockRejectedValueOnce(new Error("interrupción simulada"));
    sendText.mockRejectedValueOnce(new WhatsAppSendError("retryable","META_RATE_LIMIT"));
    await post(event([msg("retry")]));
    await worker.runOnce();
    expect((await rows())[0]).toMatchObject({state:"pending",process_attempts:1});
    await forceRetry();await worker.runOnce();
    expect(process).toHaveBeenCalledTimes(2);
    expect(process.mock.calls[0]).toEqual(process.mock.calls[1]);
    await worker.runOnce();
    expect((await rows())[0]).toMatchObject({state:"ready",send_attempts:1});
    await forceRetry();await worker.runOnce();
    expect((await rows())[0]).toMatchObject({state:"sent",send_attempts:2});
    expect(process).toHaveBeenCalledTimes(2);
  });

  it("no reenvía texto incierto ni confirma propuesta no entregada; permite nueva consulta",async()=>{
    sendText.mockRejectedValueOnce(new Error("timeout desconocido"));
    await post(event([msg("uncertain"),msg("next","Confirmo"),msg("fresh","Consultar otra vez"),msg("other","Hola",other)]));
    await worker.runOnce();await worker.runOnce();
    expect((await rows())[0]).toMatchObject({state:"uncertain"});
    while(await worker.runOnce()){}
    expect((await rows()).map((r:any)=>r.state)).toEqual(["uncertain","sent","sent","sent"]);
    expect((await rows())[1].response_text).toContain("fuera de orden");
    expect(process).toHaveBeenCalledTimes(3);expect(sendText).toHaveBeenCalledTimes(4);
  });

  it("lease de envío abandonado queda incierto, nunca reenvía automáticamente",async()=>{
    await post(event([msg("crash")]));
    await worker.runOnce(); // respuesta lista
    const claim=await store.claim();expect(claim?.stage).toBe("text");
    await AppDataSource.query("UPDATE whatsapp_inbox SET lease_until=now()-interval '1 sec' WHERE id=$1",[claim!.id]);
    expect(await worker.runOnce()).toBe(false);
    expect((await rows())[0]).toMatchObject({state:"uncertain"});
    expect(sendText).not.toHaveBeenCalled();
  });

  it("audio transcrito una sola vez y persistido antes del intento, texto primero, falla voz sin repetir texto",async()=>{
    const transcribe=jest.fn(async()=>({kind:"audio_transcript" as const,text:"Quiero consultar"}));
    const sendAudio=jest.fn(async()=>{throw new Error("audio indisponible");});
    audio={transcribe,sendAudio};
    process.mockRejectedValueOnce(new Error("interrupción"));
    await post(event([audioMsg("audio")]));
    await worker.runOnce();
    expect((await rows())[0]).toMatchObject({transcript:"Quiero consultar",confidence:null,state:"pending"});
    await forceRetry();await worker.runOnce();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0]).toEqual(process.mock.calls[1]);
    expect(process.mock.calls[1][2]).toEqual({kind:"audio_transcript",text:"Quiero consultar"});
    expect(sendAudio).not.toHaveBeenCalled();
    await worker.runOnce();
    expect((await rows())[0]).toMatchObject({state:"sent",audio_state:"pending"});
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendAudio).not.toHaveBeenCalled();
    await worker.runOnce();
    expect(sendAudio).toHaveBeenCalledWith({phoneNumberId:account.phoneNumberId,recipient:"+"+sender,
      audioText:"Asistente virtual del negocio: Respuesta ficticia La voz es generada por IA."});
    expect((await rows())[0]).toMatchObject({state:"sent",audio_state:"uncertain"});
    expect(await worker.runOnce()).toBe(false);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("afirmación atrasada o del mismo segundo no confirma; sólo una posterior a la propuesta enviada llega a P4",async()=>{
    const pending={operationId:randomUUID(),action:{kind:"cancel" as const,appointmentId:randomUUID()},
      confirmationText:"¿Confirmás?",timezone:"UTC"};
    const proposal={status:200,body:{messageId:"ficticio",conversationId:"ficticio",version:1,text:"¿Confirmás?",audioText:"¿Confirmás?",pending}};
    const t0=Math.floor(Date.now()/1000);
    process.mockResolvedValueOnce(proposal);
    await post(event([msg("proposed","Cancelar",sender,String(t0))]));
    await worker.runOnce();await worker.runOnce();
    const previous=(await rows())[0];
    expect(previous.proposal_pending).toBe(true);
    expect(previous.text_sent_at).toBeInstanceOf(Date);
    await post(event([msg("too-old","Confirmo",sender,String(t0))]));
    await worker.runOnce();await worker.runOnce();
    expect(process).toHaveBeenCalledTimes(1);
    expect((await rows())[1].response_text).toContain("fuera de orden");

    // El cliente vuelve a consultar y sólo confirma la nueva propuesta.
    const t1=Math.floor(Date.now()/1000)+2;
    process.mockResolvedValueOnce(proposal);
    await post(event([msg("proposed-new","Cancelar",sender,String(t1))]));
    await worker.runOnce();await worker.runOnce();
    await post(event([msg("yes","Confirmo",sender,String(t1+2))]));
    await worker.runOnce();await worker.runOnce();
    expect(process).toHaveBeenCalledTimes(3);
    expect(process.mock.calls[2][2]).toEqual({kind:"text",text:"Confirmo"});
  });

  it("sin STT usa texto de respaldo y no llama a P4; fuera de ventana no procesa ni envía",async()=>{
    await post(event([audioMsg("no-stt"),msg("expired","Confirmo",other,String(Math.floor(Date.now()/1000)-90000))]));
    while(await worker.runOnce()){}
    expect(process).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0][2]).toContain("no tomé esta nota de voz como confirmación");
    expect((await rows()).map((r:any)=>r.state)).toEqual(["sent","failed"]);
  });
});
