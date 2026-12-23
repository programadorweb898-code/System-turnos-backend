import type { Input, ReceptionistCustomerContext } from "../receptionist/receptionist.conversation.types.js";
import type { StoredResult } from "../receptionist/receptionist.conversation.store.js";

// Solamente configuración verificada por el operador del canal; nunca crear
// una cuenta mediante datos del webhook o por coincidencia de teléfono.
export interface VerifiedWhatsAppAccount {
  tenantId: string;
  phoneNumberId: string;
  wabaId: string;
  accessToken: string;
  graphVersion: string;
  verified: true;
}
export type WhatsAppAccountResolver = (phoneNumberId:string)=>Promise<VerifiedWhatsAppAccount|undefined>;
export interface WhatsAppAudioAdapter {
  transcribe(input:{phoneNumberId:string;mediaId:string;mimeType?:string;sha256?:string}):
    Promise<{kind:"audio_transcript";text:string;confidence?:number}>;
  sendAudio?(input:{phoneNumberId:string;recipient:string;audioText:string}):Promise<{messageId:string}>;
}
export interface WhatsAppTextSender {
  sendText(account:VerifiedWhatsAppAccount,recipient:string,text:string):Promise<{messageId:string}>;
}
export interface WhatsAppConversation {
  process(ctx:ReceptionistCustomerContext,messageId:string,input:Input):Promise<StoredResult>;
}
export interface InboundMessage {
  id:string;
  tenantId:string;
  phoneNumberId:string;
  wabaId:string;
  sender:string;
  wamid:string;
  messageAt:Date;
  kind:"text"|"audio";
  text?:string;
  mediaId?:string;
  mimeType?:string;
  sha256?:string;
}
