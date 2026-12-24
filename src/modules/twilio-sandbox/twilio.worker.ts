import {createHmac} from "node:crypto";
import {isAffirmative} from "../receptionist/receptionist.conversation.validation.js";
import type {Input} from "../receptionist/receptionist.conversation.types.js";
import type {WhatsAppConversation} from "../whatsapp/whatsapp.types.js";
import {messageSid,type TwilioSandboxConfig} from "./twilio.config.js";
import {TwilioSandboxStore,type SandboxClaim} from "./twilio.store.js";
import {TwilioSendError,type SandboxSender,type SandboxAudio} from "./twilio.transport.js";
const prefix="Asistente virtual del negocio: ";
export class TwilioSandboxWorker{
 constructor(private readonly config:TwilioSandboxConfig,private readonly conversation:WhatsAppConversation,private readonly sender:SandboxSender,private readonly audio?:SandboxAudio,private readonly store=new TwilioSandboxStore()){}
 private async reply(c:SandboxClaim,text:string,code?:string){
  const suffix=code?`\nPara confirmar, escribí: confirmo ${code}.` : "";
  // Nunca truncar una propuesta: se debe ver completa antes de confirmarla.
  if(prefix.length+text.length+suffix.length>1600){await this.store.ready(c,prefix+"La respuesta excede el límite de WhatsApp Sandbox. Pedime menos detalles; no se habilitó confirmación.");return;}
  await this.store.ready(c,prefix+text+suffix,code);
 }
 async runOnce():Promise<boolean>{
  const c=await this.store.claim();if(!c)return false;
  // Una reasignación o revocación de configuración invalida trabajo anterior.
  if(c.tenant_id!==this.config.tenantId||c.account_sid!==this.config.accountSid||c.sender!==this.config.allowedSender||c.recipient!==this.config.sandboxNumber||Date.now()-c.created_at.getTime()>=24*60*60*1000){await this.store.fail(c,"permanent","CHANNEL_OR_WINDOW_INVALID");return true;}
  if(c.stage==="send"){
   try{const sid=await this.sender.send(c.response_text!);if(!messageSid.safeParse(sid).success)throw new TwilioSendError("uncertain");await this.store.sent(c,sid);}
   catch(e){await this.store.fail(c,e instanceof TwilioSendError?e.kind:"uncertain","SEND_FAILED");}
   return true;
  }
  try{
   let input:Input;
   if(c.kind==="unsupported"){await this.reply(c,"Enviá el pedido por texto o nota de voz OGG. No se modificó ningún turno.");return true;}
   if(c.kind==="audio"){
    try{
     const text=c.transcript??await this.audio?.transcribe(c.message_sid,c.media_path!);
     if(!text?.trim()||text.length>2000)throw new Error();
     if(!c.transcript&&!await this.store.transcript(c,text))return true;
     input={kind:"audio_transcript",text};
    }catch{await this.reply(c,"No pude transcribir el audio. Escribí tu pedido; no se modificó ningún turno.");return true;}
   }else input={kind:"text",text:c.input_text!};
   // Twilio no firma un timestamp de creación en el webhook. Código de
   // propuesta único, recibido por escrito, evita aplicar un 'confirmo' atrasado.
   const match=/^confirmo\s+([a-f0-9]{10})[.!]?$/i.exec(input.text.trim());
   if(match||isAffirmative({kind:"text",text:input.text})){
    const code=await this.store.previousCode(c);
    if(input.kind!=="text"||!match||match[1].toUpperCase()!==code){
     await this.reply(c,code?"Para esta propuesta hace falta el código de confirmación por escrito. No se modificó ningún turno.":"No hay una propuesta entregada para confirmar. Consultá nuevamente.",code);return true;
    }
    input={kind:"text",text:"confirmo"};
   }
   const phone=c.sender.slice("whatsapp:".length);
   const result=await this.conversation.process({tenantId:c.tenant_id,channel:"whatsapp",customerKey:`twilio-sandbox:${c.account_sid}:${phone}`,phone},c.id,input);
   const body=result.body as {text?:unknown;pending?:unknown};
   if(result.status!==200){if(result.status===503){await this.reply(c,"No pude atender este pedido ahora. Consultá nuevamente.");return true;}throw new Error();}
   if(typeof body.text!=="string"||!body.text.trim())throw new Error();
   const code=body.pending&&typeof body.pending==="object"?createHmac("sha256",this.config.authToken).update(c.id).digest("hex").slice(0,10).toUpperCase():undefined;
   await this.reply(c,body.text,code);
  }catch{await this.store.fail(c,"retry","PROCESS_FAILED");}
  return true;
 }
}
