import {z} from "zod";

const nonempty=z.string().min(1).max(4096).refine(value=>value.trim()===value&&!/[\x00-\x1f\x7f]/u.test(value));
const numericId=z.string().regex(/^\d{1,32}$/);
const accountSchema=z.strictObject({
 tenantId:z.string().uuid().transform(value=>value.toLowerCase()),phoneNumberId:numericId,wabaId:numericId,
 accessToken:nonempty,graphVersion:z.string().regex(/^v\d{1,3}\.\d{1,2}$/),verified:z.literal(true)
});
export type ConfiguredWhatsAppAccount=z.infer<typeof accountSchema>;
const speechSchema=z.strictObject({
 baseUrl:nonempty.refine(value=>{
  try{const url=new URL(value);return url.protocol==="https:"&&!url.username&&!url.password&&!url.search&&!url.hash;}
  catch{return false;}
 }),apiKey:nonempty,sttModel:nonempty,ttsModel:nonempty,voice:nonempty
});
export type WhatsAppSpeechConfig=z.infer<typeof speechSchema>;
export type WhatsAppRuntimeConfig={verifyToken:string;appSecret:string;accounts:Map<string,ConfiguredWhatsAppAccount>;speech?:WhatsAppSpeechConfig};
const invalid=()=>new Error("Configuración de WhatsApp inválida o incompleta. Revisá las variables de servidor; no se activó el canal.");

/** En P5 la conexión es opt-in de staging/desarrollo, nunca de producción. */
export function readWhatsAppRuntimeConfig(source:NodeJS.ProcessEnv=process.env,nodeEnv=source.NODE_ENV??"development"):WhatsAppRuntimeConfig|undefined{
 if(nodeEnv==="production"||source.WHATSAPP_ENABLED!=="true")return undefined;
 try{
  const verifyToken=nonempty.min(16).parse(source.WHATSAPP_VERIFY_TOKEN);
  const appSecret=nonempty.min(16).parse(source.WHATSAPP_APP_SECRET);
  const accounts=z.array(accountSchema).min(1).max(1000).parse(JSON.parse(source.WHATSAPP_ACCOUNTS_JSON??""));
  // Una cuenta/número por negocio durante P5; nunca se comparten identidades entre tenants.
  if(new Set(accounts.map(a=>a.phoneNumberId)).size!==accounts.length||
     new Set(accounts.map(a=>a.tenantId)).size!==accounts.length||
     new Set(accounts.map(a=>a.wabaId)).size!==accounts.length)throw invalid();
  const speech=source.WHATSAPP_AUDIO_ENABLED==="true"?speechSchema.parse({
   baseUrl:source.WHATSAPP_AUDIO_BASE_URL,apiKey:source.WHATSAPP_AUDIO_API_KEY,
   sttModel:source.WHATSAPP_AUDIO_STT_MODEL,ttsModel:source.WHATSAPP_AUDIO_TTS_MODEL,voice:source.WHATSAPP_AUDIO_VOICE
  }):undefined;
  return {verifyToken,appSecret,accounts:new Map(accounts.map(a=>[a.phoneNumberId,a])),...(speech?{speech}:{})};
 }catch{throw invalid();}
}
