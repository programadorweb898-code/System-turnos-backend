import {isAffirmative} from "../receptionist/receptionist.conversation.validation.js";
import type {Input,ReceptionistCustomerContext} from "../receptionist/receptionist.conversation.types.js";
import {WhatsAppStore,type Claim} from "./whatsapp.store.js";
import {MetaWhatsAppTextSender,WhatsAppSendError} from "./whatsapp.sender.js";
import {verifiedAccount,wamid} from "./whatsapp.webhook.js";
import type {VerifiedWhatsAppAccount,WhatsAppAccountResolver,WhatsAppAudioAdapter,WhatsAppConversation,WhatsAppTextSender} from "./whatsapp.types.js";

const WINDOW=24*60*60*1000;
const FALLBACK="No pude atender este pedido por ahora. Escribí nuevamente o consultá al negocio.";
const AUDIO_FALLBACK="No pude transcribir el audio. Escribí tu pedido; no tomé esta nota de voz como confirmación.";
const PREFIX="Asistente virtual del negocio: ";
function outbound(text:string,audio:boolean){
  const suffix=audio?" La voz es generada por IA.":"";
  const room=4096-PREFIX.length-suffix.length;
  const clipped=text.length>room?text.slice(0,room-36)+"… (pedime más detalles).":text;
  return PREFIX+clipped+suffix;
}
export class WhatsAppWorker{
  private readonly store:WhatsAppStore;
  private readonly sender:WhatsAppTextSender;
  constructor(private readonly options:{
    resolveAccount:WhatsAppAccountResolver;conversation:WhatsAppConversation;store?:WhatsAppStore;
    sender?:WhatsAppTextSender;audioFor?:(account:VerifiedWhatsAppAccount)=>WhatsAppAudioAdapter|undefined
  }){
    this.store=options.store??new WhatsAppStore();this.sender=options.sender??new MetaWhatsAppTextSender();
  }
  async runOnce():Promise<boolean>{
    const c=await this.store.claim();
    if(!c)return false;
    let account:VerifiedWhatsAppAccount|undefined;
    try{
      const a=verifiedAccount(await this.options.resolveAccount(c.phone_number_id),c.phone_number_id,c.waba_id);
      if(a?.tenantId===c.tenant_id)account=a;
    }catch{
      if(c.stage==="process")await this.store.processFailed(c,"ACCOUNT_LOOKUP_FAILED");
      else if(c.stage==="text")await this.store.textFailed(c,"retryable","ACCOUNT_LOOKUP_FAILED");
      else await this.store.audioFinished(c,"failed");
      return true;
    }
    if(!account){
      if(c.stage==="process")await this.store.processFailed(c,"CHANNEL_NOT_VERIFIED",false);
      else if(c.stage==="text")await this.store.textFailed(c,"permanent","CHANNEL_NOT_VERIFIED");
      else await this.store.audioFinished(c,"failed");
      return true;
    }
    // Política conservadora: ningún texto/audio libre fuera de la ventana
    // por el mensaje original firmado. No se envían plantillas ni campañas.
    if(Date.now()-c.message_at.getTime()>=WINDOW){
      if(c.stage==="process")await this.store.processFailed(c,"SERVICE_WINDOW_EXPIRED",false);
      else if(c.stage==="text")await this.store.textFailed(c,"permanent","SERVICE_WINDOW_EXPIRED");
      else await this.store.audioFinished(c,"failed");
      return true;
    }

    if(c.stage==="process"){await this.process(c,account);return true;}
    if(c.stage==="text"){
      try{
        const result=await this.sender.sendText(account,c.sender,c.response_text!);
        const validated=wamid.safeParse(result.messageId);
        if(!validated.success)throw new WhatsAppSendError("uncertain","TEXT_DELIVERY_UNCERTAIN");
        // Persistir el texto aceptado antes de cualquier intento de audio.
        await this.store.sent(c,validated.data);
      }catch(e){
        const safe=e instanceof WhatsAppSendError?e:new WhatsAppSendError("uncertain","TEXT_DELIVERY_UNCERTAIN");
        await this.store.textFailed(c,safe.kind,safe.code);
      }
      return true;
    }
    try{
      const audio=this.options.audioFor?.(account);
      if(!audio?.sendAudio||!c.audio_text){await this.store.audioFinished(c,"failed");return true;}
      const result=await audio.sendAudio({phoneNumberId:account.phoneNumberId,recipient:"+"+c.sender,audioText:c.audio_text});
      const validated=wamid.safeParse(result.messageId);
      if(!validated.success){await this.store.audioFinished(c,"uncertain");return true;}
      await this.store.audioFinished(c,"sent",validated.data);
    }catch(e){
      const code=e&&typeof e==="object"&&"code" in e?e.code:undefined;
      const priorFailure=["AUDIO_DISABLED","AUDIO_IDENTITY","AUDIO_INVALID","AUDIO_UNAVAILABLE"].includes(String(code));
      await this.store.audioFinished(c,priorFailure?"failed":"uncertain");
    }
    return true;
  }

  private async process(c:Claim,account:VerifiedWhatsAppAccount):Promise<void>{
    try{
      const ctx:ReceptionistCustomerContext={tenantId:account.tenantId,channel:"whatsapp",customerKey:c.sender,phone:"+"+c.sender};
      let input:Input;
      let audioOutput=false;
      if(c.kind==="text"){
        const text=c.input_text?.trim()??"";
        if(!text||text.length>2000){await this.store.ready(c,outbound("El mensaje es demasiado extenso. Enviá el pedido en un texto breve.",false),null);return;}
        input={kind:"text",text};
      }else{
        const audio=this.options.audioFor?.(account);
        if(c.transcript!==null){
          input={kind:"audio_transcript",text:c.transcript,...(c.confidence!==null?{confidence:c.confidence}:{})};
        }else{
          try{
            if(!audio||!c.media_id)throw new Error();
            const result=await audio.transcribe({phoneNumberId:account.phoneNumberId,mediaId:c.media_id,
              ...(c.mime_type?{mimeType:c.mime_type}:{}),...(c.sha256?{sha256:c.sha256}:{})});
            const text=result.text?.trim();
            if(result.kind!=="audio_transcript"||!text||text.length>2000||
              (result.confidence!==undefined&&(!Number.isFinite(result.confidence)||result.confidence<0||result.confidence>1)))throw new Error();
            if(!await this.store.saveTranscript(c,text,result.confidence))return;
            input={kind:"audio_transcript",text,...(result.confidence!==undefined?{confidence:result.confidence}:{})};
          }catch{await this.store.ready(c,outbound(AUDIO_FALLBACK,false),null);return;}
        }
        audioOutput=Boolean(audio?.sendAudio);
      }
      if(isAffirmative(input)&&!await this.store.hasDeliveredProposal(c)){
        await this.store.ready(c,outbound("No puedo confirmar esa propuesta: el mensaje pudo llegar fuera de orden. Consultá nuevamente y confirmá por texto una propuesta actual.",false),null);
        return;
      }
      const result=await this.options.conversation.process(ctx,c.id,input);
      const body=result.body as {text?:unknown;audioText?:unknown;pending?:unknown};
      if(result.status===200&&typeof body.text==="string"&&body.text.trim()){
        // El proveedor de voz limita el texto. Ante una respuesta larga,
        // conservar íntegro el aviso de texto (hasta el límite Meta) y no
        // enviar una versión de voz abreviada que cambie su significado.
        const withAudio=audioOutput&&outbound(body.text,true).length<=2000;
        const text=outbound(body.text,withAudio);
        await this.store.ready(c,text,withAudio?text:null,body.pending!==null&&typeof body.pending==="object");
      }else if(result.status===503){
        // P4 guardó una respuesta no mutante con error; no inventar éxito.
        await this.store.ready(c,outbound(FALLBACK,false),null);
      }else{
        await this.store.processFailed(c,"CONVERSATION_RESULT_INVALID");
      }
    }catch{
      // Si una confirmación pudo haberse aplicado, el mismo UUID se reintenta
      // y P4 recupera ledger, nunca se vuelve a ejecutar con un ID diferente.
      await this.store.processFailed(c,"CONVERSATION_RETRY_REQUIRED");
    }
  }
}
