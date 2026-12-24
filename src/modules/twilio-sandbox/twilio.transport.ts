import {messageSid,type TwilioSandboxConfig} from "./twilio.config.js";
import {opusDurationSeconds} from "../whatsapp-audio/opus.js";
export class TwilioSendError extends Error{constructor(readonly kind:"retry"|"permanent"|"uncertain"){super("No se pudo verificar envío Twilio.");}}
const auth=(c:TwilioSandboxConfig)=>"Basic "+Buffer.from(c.accountSid+":"+c.authToken).toString("base64");
async function read(r:Response,max:number):Promise<Buffer>{
 if(!r.ok||!r.body)throw new Error("Respuesta no disponible");
 const n=r.headers.get("content-length");if(n!==null&&(!/^\d+$/.test(n)||Number(n)>max)){await r.body.cancel();throw new Error("Respuesta excesiva");}
 const reader=r.body.getReader();let length=0;const chunks:Buffer[]=[];
 try{for(;;){const x=await reader.read();if(x.done)break;length+=x.value.length;if(length>max)throw new Error("Respuesta excesiva");chunks.push(Buffer.from(x.value));}}
 catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
 return Buffer.concat(chunks,length);
}
export interface SandboxSender{send(text:string):Promise<string>}
export class TwilioSandboxSender implements SandboxSender{
 constructor(private readonly config:TwilioSandboxConfig,private readonly request:typeof fetch=fetch){}
 async send(text:string):Promise<string>{
  if(!text.trim()||text.length>1600)throw new TwilioSendError("permanent");
  const url=`https://api.twilio.com/2010-04-01/Accounts/${this.config.accountSid}/Messages.json`;
  try{const r=await this.request(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),headers:{Authorization:auth(this.config),"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({From:this.config.sandboxNumber,To:this.config.allowedSender,Body:text})});
   if(r.status===429){await r.body?.cancel();throw new TwilioSendError("retry");}
   if(r.status>=400&&r.status<500){await r.body?.cancel();throw new TwilioSendError("permanent");}
   const result=JSON.parse((await read(r,64*1024)).toString("utf8"));
   if(!messageSid.safeParse(result.sid).success||result.account_sid!==this.config.accountSid||result.to!==this.config.allowedSender||result.from!==this.config.sandboxNumber)throw new Error("Respuesta ambigua");
   return result.sid;
  }catch(e){if(e instanceof TwilioSendError)throw e;throw new TwilioSendError("uncertain");}
 }
}
export interface SandboxAudio{transcribe(sid:string,path:string):Promise<string>}
export class TwilioSandboxAudio implements SandboxAudio{
 constructor(private readonly config:TwilioSandboxConfig,private readonly request:typeof fetch=fetch){}
 async transcribe(sid:string,path:string):Promise<string>{
  const speech=this.config.speech;
  const prefix=`/2010-04-01/Accounts/${this.config.accountSid}/Messages/${sid}/Media/`;
  if(!speech||!messageSid.safeParse(sid).success||!path.startsWith(prefix)||!/^ME[0-9a-fA-F]{32}$/.test(path.slice(prefix.length)))throw new Error("Audio no disponible");
  const r=await this.request("https://api.twilio.com"+path,{redirect:"error",signal:AbortSignal.timeout(20000),headers:{Authorization:auth(this.config)}});
  if(!/^audio\/(ogg|opus)(?:;\s*codecs\s*=\s*"?opus"?)?$/i.test(r.headers.get("content-type")??""))throw new Error("Audio no válido");
  const bytes=await read(r,5*1024*1024);opusDurationSeconds(bytes,120);
  const form=new FormData();form.append("file",new Blob([Uint8Array.from(bytes)],{type:"audio/ogg"}),"voice.ogg");form.append("model",speech.model);form.append("language","es");form.append("response_format","json");
  const out=await this.request(speech.baseUrl.replace(/\/+$/,"")+"/audio/transcriptions",{method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),headers:{Authorization:"Bearer "+speech.apiKey},body:form});
  const result=JSON.parse((await read(out,64*1024)).toString("utf8"));
  if(typeof result.text!=="string"||!result.text.trim()||result.text.length>2000)throw new Error("Audio no válido");
  return result.text.trim(); // no inventar confianza; sólo lectura o propuesta
 }
}
