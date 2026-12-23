import {createHash,timingSafeEqual} from "node:crypto";
import {opusDurationSeconds} from "./opus.js";

export type WhatsAppAudioConfig={
 metaAccessToken:string; phoneNumberId:string; graphVersion:string;
 provider:{baseUrl:string;apiKey:string;sttModel:string;ttsModel:string;voice:string};
};
export type AudioTranscript={kind:"audio_transcript";text:string;confidence?:number};
export interface WhatsAppAudioPort{
 transcribe(input:{phoneNumberId:string;mediaId:string;mimeType?:string;sha256?:string}):Promise<AudioTranscript>;
 sendAudio(input:{phoneNumberId:string;recipient:string;audioText:string}):Promise<{messageId:string}>;
}
export class WhatsAppAudioError extends Error{
 constructor(readonly code:"AUDIO_DISABLED"|"AUDIO_IDENTITY"|"AUDIO_INVALID"|"AUDIO_UNAVAILABLE"|"AUDIO_SEND_UNCERTAIN"){
  super("No se pudo procesar el audio. Continuá por texto.");this.name="WhatsAppAudioError";
 }
}
const invalid=()=>new WhatsAppAudioError("AUDIO_INVALID");
const unavailable=()=>new WhatsAppAudioError("AUDIO_UNAVAILABLE");
const MAX_BYTES=5*1024*1024,MAX_SECONDS=120,MAX_JSON=64*1024,MAX_TEXT=2000;
const id=(v:unknown):v is string=>typeof v==="string"&&/^\d{1,32}$/.test(v);
const obj=(x:unknown):Record<string,unknown>=>{if(!x||typeof x!=="object"||Array.isArray(x))throw invalid();return x as Record<string,unknown>;};
function oggMime(value:unknown,optional=false):boolean{
 if(value===undefined&&optional)return true;
 if(typeof value!=="string")return false;
 return /^audio\/(ogg|opus)(?:\s*;\s*codecs\s*=\s*"?opus"?)?$/i.test(value.trim());
}
function digest(value:unknown):Buffer{
 if(typeof value!=="string")throw invalid();
 if(/^[a-f0-9]{64}$/i.test(value))return Buffer.from(value,"hex");
 if(/^[A-Za-z0-9+/]{43}=$/.test(value))return Buffer.from(value,"base64");
 throw invalid();
}
function checkDigest(value:unknown,actual:Buffer){const expected=digest(value);if(expected.length!==actual.length||!timingSafeEqual(expected,actual))throw invalid();}
function mediaUrl(raw:unknown):URL{
 if(typeof raw!=="string"||raw.length>4096)throw invalid();
 let u:URL;try{u=new URL(raw)}catch{throw invalid()}
 if(u.protocol!=="https:"||u.hostname!=="lookaside.fbsbx.com"||u.port||u.username||u.password||u.hash||!u.pathname.startsWith("/whatsapp_business/"))throw invalid();
 return u;
}
async function read(response:Response,cap:number):Promise<Buffer>{
 if(!response.ok||!response.body)throw unavailable();
 const size=response.headers.get("content-length");
 if(size!==null&&(!/^\d+$/.test(size)||Number(size)>cap)){await response.body.cancel();throw invalid();}
 const reader=response.body.getReader();const chunks:Buffer[]=[];let length=0;
 try{while(true){const next=await reader.read();if(next.done)break;length+=next.value.length;if(length>cap)throw invalid();chunks.push(Buffer.from(next.value));}}
 catch(e){await reader.cancel().catch(()=>{});throw e}
 finally{reader.releaseLock()}
 return Buffer.concat(chunks,length);
}
async function json(response:Response):Promise<Record<string,unknown>>{
 const result=await read(response,MAX_JSON);try{return obj(JSON.parse(result.toString("utf8")))}catch{throw unavailable()}
}
function validAudio(data:Buffer){try{opusDurationSeconds(data,MAX_SECONDS)}catch{throw invalid()}}
function blob(data:Buffer):Blob{return new Blob([Uint8Array.from(data)],{type:"audio/ogg"});}

// Instanciar sólo tras verificar webhook, WABA y asignación tenant/phoneNumberId
// en servidor. El adaptador no acepta URL, token ni destino desde el modelo.
export class WhatsAppAudioService implements WhatsAppAudioPort{
 private readonly base:URL;
 constructor(private readonly config:WhatsAppAudioConfig,private readonly request:typeof fetch=fetch){
  try{
   this.base=new URL(config.provider.baseUrl);
   if(this.base.protocol!=="https:"||this.base.username||this.base.password||this.base.search||this.base.hash||
    !id(config.phoneNumberId)||!/^v\d+\.\d+$/.test(config.graphVersion)||
    ![config.metaAccessToken,config.provider.apiKey,config.provider.sttModel,config.provider.ttsModel,config.provider.voice].every(v=>typeof v==="string"&&v.trim().length>0))throw invalid();
  }catch{throw new WhatsAppAudioError("AUDIO_DISABLED")}
 }
 private identity(phoneNumberId:string){if(phoneNumberId!==this.config.phoneNumberId)throw new WhatsAppAudioError("AUDIO_IDENTITY")}
 private graph(path:string){return new URL("https://graph.facebook.com/"+this.config.graphVersion+"/"+path);}
 private provider(path:string){return new URL(this.base.href.replace(/\/+$/,"")+"/"+path)}
 private async call(url:URL,token:string,init:RequestInit={}):Promise<Response>{
  try{return await this.request(url,{...init,redirect:"error",signal:AbortSignal.timeout(20000),headers:{...init.headers,Authorization:"Bearer "+token}})}
  catch{throw unavailable()}
 }
 private async meta(url:URL,init?:RequestInit){return this.call(url,this.config.metaAccessToken,init)}
 private async speech(path:string,init:RequestInit){return this.call(this.provider(path),this.config.provider.apiKey,init)}
 async transcribe(input:{phoneNumberId:string;mediaId:string;mimeType?:string;sha256?:string}):Promise<AudioTranscript>{
  this.identity(input.phoneNumberId);
  if(!id(input.mediaId)||!oggMime(input.mimeType,true))throw invalid();
  try{
   const metaUrl=this.graph(input.mediaId);
   // Meta verifica pertenencia del medio al número provisto en el query.
   metaUrl.searchParams.set("phone_number_id",input.phoneNumberId);
   const metadata=await json(await this.meta(metaUrl));
   if(metadata.id!==input.mediaId||metadata.messaging_product!=="whatsapp"||!oggMime(metadata.mime_type))throw invalid();
   const size=typeof metadata.file_size==="string"&&/^\d+$/.test(metadata.file_size)?Number(metadata.file_size):metadata.file_size;
   if(typeof size!=="number"||!Number.isSafeInteger(size)||size<1||size>MAX_BYTES)throw invalid();
   const hash=digest(metadata.sha256);
   if(input.sha256!==undefined)checkDigest(input.sha256,hash);
   const download=await this.meta(mediaUrl(metadata.url));
   if(!download.ok)throw unavailable();
   if(!oggMime(download.headers.get("content-type")))throw invalid();
   const data=await read(download,MAX_BYTES);
   if(data.length!==size)throw invalid();
   checkDigest(metadata.sha256,createHash("sha256").update(data).digest());
   validAudio(data);
   const form=new FormData();
   form.append("file",blob(data),"voice.ogg");form.append("model",this.config.provider.sttModel);form.append("language","es");
   form.append("response_format","json");
   const result=await json(await this.speech("audio/transcriptions",{method:"POST",body:form}));
   if(typeof result.text!=="string"||!result.text.trim()||result.text.length>MAX_TEXT)throw invalid();
   // La API compatible no define una confianza calibrada para la transcripción
   // completa. No usar logprobs o un campo arbitrario como probabilidad.
   return {kind:"audio_transcript",text:result.text.trim()};
  }catch(e){if(e instanceof WhatsAppAudioError)throw e;throw unavailable()}
 }
 async sendAudio(input:{phoneNumberId:string;recipient:string;audioText:string}):Promise<{messageId:string}>{
  this.identity(input.phoneNumberId);
  if(!/^\+[1-9]\d{7,14}$/.test(input.recipient)||typeof input.audioText!=="string"||!input.audioText.trim()||input.audioText.length>MAX_TEXT)throw invalid();
  try{
   const generated=await this.speech("audio/speech",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({model:this.config.provider.ttsModel,voice:this.config.provider.voice,input:input.audioText,response_format:"opus"})});
   if(!generated.ok)throw unavailable();
   if(!oggMime(generated.headers.get("content-type")))throw invalid();
   const data=await read(generated,MAX_BYTES);validAudio(data);
   const form=new FormData();form.append("messaging_product","whatsapp");form.append("type","audio/ogg");form.append("file",blob(data),"reply.ogg");
   const media=await json(await this.meta(this.graph(input.phoneNumberId+"/media"),{method:"POST",body:form}));
   if(!id(media.id))throw invalid();
   // A partir del intento de envío el resultado puede ser incierto. No
   // reintentar a ciegas y jamás volver a ejecutar la operación de agenda.
   try{
    const sent=await json(await this.meta(this.graph(input.phoneNumberId+"/messages"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({messaging_product:"whatsapp",recipient_type:"individual",to:input.recipient,type:"audio",audio:{id:media.id,voice:true}})}));
    const messages=sent.messages;
    if(!Array.isArray(messages)||messages.length!==1||typeof messages[0]?.id!=="string"||!messages[0].id.startsWith("wamid.")||messages[0].id.length>512)throw invalid();
    return {messageId:messages[0].id};
   }catch{throw new WhatsAppAudioError("AUDIO_SEND_UNCERTAIN")}
  }catch(e){if(e instanceof WhatsAppAudioError)throw e;throw unavailable()}
 }
}
