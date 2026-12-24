import {z} from "zod";
export const accountSid=z.string().regex(/^AC[0-9a-fA-F]{32}$/);
export const messageSid=z.string().regex(/^(SM|MM)[0-9a-fA-F]{32}$/);
const address=z.string().regex(/^whatsapp:\+[1-9]\d{7,14}$/);
const secret=z.string().min(16).max(256).refine(v=>v.trim()===v&&!/[\x00-\x1f\x7f]/u.test(v));
const baseUrl=z.string().max(2048).refine(v=>{try{const u=new URL(v);return u.protocol==="https:"&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}});
export const sandboxPath="/api/v1/webhooks/twilio-sandbox";
const schema=z.strictObject({tenantId:z.string().uuid(),accountSid,authToken:secret,sandboxNumber:address,allowedSender:address,
  webhookUrl:baseUrl.refine(v=>new URL(v).pathname===sandboxPath),
  speech:z.strictObject({baseUrl,apiKey:secret,model:z.string().min(1).max(200)}).optional()}).refine(v=>v.sandboxNumber!==v.allowedSender);
export type TwilioSandboxConfig=z.infer<typeof schema>;
export function readTwilioSandboxConfig(source:NodeJS.ProcessEnv=process.env,nodeEnv=source.NODE_ENV??"development"):TwilioSandboxConfig|undefined{
 if(nodeEnv==="production"||source.TWILIO_SANDBOX_ENABLED!=="true")return undefined;
 try{return schema.parse({tenantId:source.TWILIO_SANDBOX_TENANT_ID,accountSid:source.TWILIO_SANDBOX_ACCOUNT_SID,authToken:source.TWILIO_SANDBOX_AUTH_TOKEN,
 sandboxNumber:source.TWILIO_SANDBOX_NUMBER,allowedSender:source.TWILIO_SANDBOX_ALLOWED_SENDER,webhookUrl:source.TWILIO_SANDBOX_WEBHOOK_URL,
 speech:source.TWILIO_SANDBOX_AUDIO_ENABLED==="true"?{baseUrl:source.TWILIO_SANDBOX_AUDIO_BASE_URL,apiKey:source.TWILIO_SANDBOX_AUDIO_API_KEY,model:source.TWILIO_SANDBOX_AUDIO_STT_MODEL}:undefined});}
 catch{throw new Error("Configuración Twilio Sandbox inválida; canal no activado.");}
}
