import {createHash,createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import type {InboundMessage,VerifiedWhatsAppAccount,WhatsAppAccountResolver} from "./whatsapp.types.js";

const id = z.string().regex(/^\d{1,32}$/);
const sender = z.string().regex(/^[1-9]\d{7,14}$/);
export const wamid = z.string().min(7).max(512).regex(/^wamid\.[\x21-\x7e]+$/);
const timestamp = z.string().regex(/^\d{1,12}$/);
const accountSchema = z.object({
  tenantId:z.string().uuid(), phoneNumberId:id,wabaId:id,
  accessToken:z.string().min(1).max(4096),graphVersion:z.string().regex(/^v\d{1,3}\.\d{1,2}$/),
  verified:z.literal(true)
});

export function verifiedAccount(raw:unknown,phoneNumberId:string,wabaId?:string):VerifiedWhatsAppAccount|undefined{
  const parsed=accountSchema.safeParse(raw);
  if(!parsed.success || parsed.data.phoneNumberId!==phoneNumberId ||
    (wabaId!==undefined&&parsed.data.wabaId!==wabaId))return undefined;
  return {...parsed.data,tenantId:parsed.data.tenantId.toLowerCase()};
}
export function equalSecret(a:string,b:string):boolean{
  return timingSafeEqual(createHash("sha256").update(a).digest(),createHash("sha256").update(b).digest());
}
export function validSignature(raw:Buffer,signature:unknown,appSecret:string):boolean{
  // Meta Webhooks: https://developers.facebook.com/docs/graph-api/webhooks/getting-started
  if(typeof signature!=="string" || !/^sha256=[a-f0-9]{64}$/i.test(signature)||!appSecret)return false;
  const expected=createHmac("sha256",appSecret).update(raw).digest();
  return timingSafeEqual(expected,Buffer.from(signature.slice(7),"hex"));
}

export function whatsappMessageId(tenantId:string,phoneNumberId:string,customerKey:string,externalId:string):string{
  // UUIDv8 de SHA-256, ámbito inequívoco. Mismo WAMID reintentado -> mismo id P4.
  const b=createHash("sha256").update(JSON.stringify([tenantId,"whatsapp",phoneNumberId,customerKey,externalId])).digest().subarray(0,16);
  b[6]=(b[6]&0x0f)|0x80;b[8]=(b[8]&0x3f)|0x80;
  const h=b.toString("hex");
  return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20,32);
}
const messageSchema=z.object({
  from:sender,id:wamid,timestamp,type:z.string(),
  text:z.object({body:z.string().min(1).max(4096)}).optional(),
  audio:z.object({id,mime_type:z.string().max(128).optional(),sha256:z.string().max(128).optional()}).optional()
});
const valueSchema=z.object({
  messaging_product:z.literal("whatsapp"),metadata:z.object({phone_number_id:id}),
  messages:z.array(z.unknown()).max(100).optional()
});
const envelopeSchema=z.object({object:z.literal("whatsapp_business_account"),entry:z.array(z.unknown()).max(100)});
const entrySchema=z.object({id,changes:z.array(z.unknown()).max(100)});
const changeSchema=z.object({field:z.literal("messages"),value:valueSchema});

export async function extractInbound(raw:unknown,resolveAccount:WhatsAppAccountResolver,now=Date.now()):Promise<InboundMessage[]>{
  const envelope=envelopeSchema.safeParse(raw);
  if(!envelope.success)return [];
  const events:InboundMessage[]=[];
  for(const e of envelope.data.entry){
    const entry=entrySchema.safeParse(e);
    if(!entry.success)continue;
    for(const c of entry.data.changes){
      const change=changeSchema.safeParse(c);
      if(!change.success||!change.data.value.messages?.length)continue; // status: sin acciones
      const {metadata,messages}=change.data.value;
      const account=verifiedAccount(await resolveAccount(metadata.phone_number_id),metadata.phone_number_id,entry.data.id);
      if(!account)continue;
      for(const m of messages){
        const parsed=messageSchema.safeParse(m);
        if(!parsed.success)continue;
        const v=parsed.data;
        if(v.type!=="text"&&v.type!=="audio")continue;
        if(v.type==="text"&&!v.text?.body.trim())continue;
        if(v.type==="audio"&&!v.audio)continue;
        const millis=Number(v.timestamp)*1000;
        if(!Number.isSafeInteger(millis)||millis<=0||millis>now+5*60_000)continue;
        const base={
          id:whatsappMessageId(account.tenantId,account.phoneNumberId,v.from,v.id),
          tenantId:account.tenantId,phoneNumberId:account.phoneNumberId,wabaId:account.wabaId,
          sender:v.from,wamid:v.id,messageAt:new Date(millis)
        };
        if(v.type==="text")events.push({...base,kind:"text",text:v.text!.body});
        else events.push({...base,kind:"audio",mediaId:v.audio!.id,
          ...(v.audio!.mime_type?{mimeType:v.audio!.mime_type}:{}), ...(v.audio!.sha256?{sha256:v.audio!.sha256}:{})});
      }
    }
  }
  return events;
}
