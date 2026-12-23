import {wamid,verifiedAccount} from "./whatsapp.webhook.js";
import type {VerifiedWhatsAppAccount,WhatsAppTextSender} from "./whatsapp.types.js";
export class WhatsAppSendError extends Error{
  constructor(readonly kind:"retryable"|"permanent"|"uncertain",readonly code:string){super("No se pudo verificar el envío de WhatsApp.");}
}
export class MetaWhatsAppTextSender implements WhatsAppTextSender{
  constructor(private readonly request:typeof fetch=fetch){}
  async sendText(account:VerifiedWhatsAppAccount,recipient:string,text:string):Promise<{messageId:string}>{
    const a=verifiedAccount(account,account.phoneNumberId,account.wabaId);
    if(!a||!/^[1-9]\d{7,14}$/.test(recipient)||!text.trim()||text.length>4096)throw new WhatsAppSendError("permanent","INVALID_OUTBOUND");
    let response:Response;
    try{
      // Meta Cloud API oficial: https://developers.facebook.com/documentation/business-messaging/whatsapp/overview
      response=await this.request(`https://graph.facebook.com/${a.graphVersion}/${a.phoneNumberId}/messages`,{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),
        headers:{authorization:"Bearer "+a.accessToken,"content-type":"application/json"},
        body:JSON.stringify({messaging_product:"whatsapp",recipient_type:"individual",to:recipient,type:"text",text:{body:text,preview_url:false}})
      });
    }catch{throw new WhatsAppSendError("uncertain","TEXT_DELIVERY_UNCERTAIN");}
    if(response.status===429)throw new WhatsAppSendError("retryable","META_RATE_LIMIT");
    if(response.status>=500)throw new WhatsAppSendError("uncertain","TEXT_DELIVERY_UNCERTAIN");
    if(!response.ok)throw new WhatsAppSendError("permanent","META_REJECTED");
    try{
      if(!response.body)throw new Error();
      const reader=response.body.getReader(),decoder=new TextDecoder();
      let bytes=0,json="";
      while(true){
        const {done,value}=await reader.read();if(done)break;
        bytes+=value.byteLength;
        if(bytes>100_000){await reader.cancel();throw new Error();}
        json+=decoder.decode(value,{stream:true});
      }
      json+=decoder.decode();
      const result=wamid.safeParse(JSON.parse(json)?.messages?.[0]?.id);
      if(!result.success)throw new Error();
      return {messageId:result.data};
    }catch{throw new WhatsAppSendError("uncertain","TEXT_DELIVERY_UNCERTAIN");}
  }
}
