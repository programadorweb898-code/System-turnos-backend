import express from "express";
import {createHmac,createHash,timingSafeEqual} from "node:crypto";
import {messageSid,type TwilioSandboxConfig} from "./twilio.config.js";
import {TwilioSandboxStore,type SandboxEvent} from "./twilio.store.js";

/** Firma estándar Twilio form POST: URL completa literal + pares ordenados. */
export function validTwilioSignature(config:TwilioSandboxConfig,params:Record<string,string>,signature:unknown):boolean{
 if(typeof signature!=="string"||!/^[-+/A-Za-z0-9]{27}=$/.test(signature))return false;
 const data=config.webhookUrl+Object.keys(params).sort().map(k=>k+params[k]).join("");
 const expected=createHmac("sha1",config.authToken).update(data).digest();
 const actual=Buffer.from(signature,"base64");
 return actual.length===expected.length&&timingSafeEqual(actual,expected);
}
export function sandboxMessageId(config:TwilioSandboxConfig,sid:string):string{
 const b=createHash("sha256").update(JSON.stringify(["twilio-sandbox",config.tenantId,config.accountSid,config.sandboxNumber,config.allowedSender,sid])).digest().subarray(0,16);
 b[6]=(b[6]&15)|128;b[8]=(b[8]&63)|128;
 const x=b.toString("hex");return `${x.slice(0,8)}-${x.slice(8,12)}-${x.slice(12,16)}-${x.slice(16,20)}-${x.slice(20)}`;
}
export function mediaPath(config:TwilioSandboxConfig,sid:string,raw:string):string|undefined{
 try{const u=new URL(raw);const prefix=`/2010-04-01/Accounts/${config.accountSid}/Messages/${sid}/Media/`;
  if(u.origin!=="https://api.twilio.com"||u.username||u.password||u.search||u.hash||!u.pathname.startsWith(prefix)||!/^ME[0-9a-fA-F]{32}$/.test(u.pathname.slice(prefix.length)))return;
  return u.pathname;
 }catch{return undefined;}
}
export function createTwilioSandboxRouter(config:TwilioSandboxConfig,store=new TwilioSandboxStore()){
 const router=express.Router();
 router.post("/",express.raw({type:"application/x-www-form-urlencoded",limit:"64kb",inflate:false}),async(req,res)=>{
  if(!Buffer.isBuffer(req.body)||req.originalUrl!==new URL(config.webhookUrl).pathname){res.sendStatus(400);return;}
  const params:Record<string,string>=Object.create(null);
  for(const [k,v] of new URLSearchParams(req.body.toString("utf8"))){if(Object.hasOwn(params,k)){res.sendStatus(400);return;}params[k]=v;}
  if(!validTwilioSignature(config,params,req.get("X-Twilio-Signature"))){res.sendStatus(401);return;}
  const ack=()=>res.status(200).type("text/xml").send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
  // No aceptar estado de entrega, SMS, tercero, cuenta o tenant indicado por remitente.
  if(params.AccountSid!==config.accountSid||params.To!==config.sandboxNumber||params.From!==config.allowedSender||
     (params.MessageStatus&&params.MessageStatus!=="received")||(params.SmsStatus&&params.SmsStatus!=="received")||!messageSid.safeParse(params.MessageSid).success||
     (params.SmsSid&&params.SmsSid!==params.MessageSid)){ack();return;}
  // No tratar palabras de control del Sandbox como solicitudes de agenda.
  if(/^(stop|unsubscribe|cancel|end|quit|join\s+.+)$/i.test(params.Body?.trim()??"")){ack();return;}
  const sid=params.MessageSid;
  let event:SandboxEvent={id:sandboxMessageId(config,sid),tenantId:config.tenantId,accountSid:config.accountSid,sid,
    sender:config.allowedSender,recipient:config.sandboxNumber,kind:"unsupported"};
  if(params.NumMedia==="0"&&typeof params.Body==="string"&&params.Body.trim()&&params.Body.length<=2000)event={...event,kind:"text",text:params.Body.trim()};
  else if(params.NumMedia==="1"&&/^audio\/(ogg|opus)(?:;\s*codecs\s*=\s*"?opus"?)?$/i.test(params.MediaContentType0??"")){
   const path=mediaPath(config,sid,params.MediaUrl0??"");if(path)event={...event,kind:"audio",mediaPath:path};
  }
  try{await store.enqueue(event);ack();}catch{res.status(503).send("Temporalmente no disponible");}
 });
 return router;
}
