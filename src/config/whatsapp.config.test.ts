import {randomUUID} from "node:crypto";
import {readWhatsAppRuntimeConfig} from "./whatsapp.config.js";
const account={tenantId:randomUUID(),phoneNumberId:"100",wabaId:"200",accessToken:"token-de-prueba",graphVersion:"v27.0",verified:true};
const valid={WHATSAPP_ENABLED:"true",WHATSAPP_VERIFY_TOKEN:"verify-local-prueba",WHATSAPP_APP_SECRET:"appsecret-local-prueba",WHATSAPP_ACCOUNTS_JSON:JSON.stringify([account])};
describe("Configuración del canal WhatsApp P5",()=>{
 it("apagado por defecto y siempre en producción",()=>{
  expect(readWhatsAppRuntimeConfig({})).toBeUndefined();
  expect(readWhatsAppRuntimeConfig(valid,"production")).toBeUndefined();
 });
 it("resuelve sólo cuentas explícitamente asignadas a un negocio",()=>{
  const c=readWhatsAppRuntimeConfig(valid,"test")!;
  expect(c.accounts.get("100")).toEqual(account);expect(c.accounts.get("999")).toBeUndefined();
  expect(c.speech).toBeUndefined();
 });
 it("rechaza secretos ausentes y shares de número, cuenta o tenant",()=>{
  expect(()=>readWhatsAppRuntimeConfig({...valid,WHATSAPP_APP_SECRET:""})).toThrow("Configuración de WhatsApp inválida");
  for(const duplicate of [{...account,tenantId:randomUUID()},{...account,phoneNumberId:"300",wabaId:"400"},{...account,tenantId:randomUUID(),phoneNumberId:"300"}])
   expect(()=>readWhatsAppRuntimeConfig({...valid,WHATSAPP_ACCOUNTS_JSON:JSON.stringify([account,duplicate])})).toThrow("Configuración de WhatsApp inválida");
  expect(()=>readWhatsAppRuntimeConfig({...valid,WHATSAPP_ACCOUNTS_JSON:JSON.stringify([{...account,verified:false}])})).toThrow("Configuración de WhatsApp inválida");
 });
 it("la voz precisa opt-in completo y URL HTTPS sin credenciales",()=>{
  const audio={...valid,WHATSAPP_AUDIO_ENABLED:"true",WHATSAPP_AUDIO_BASE_URL:"https://example.invalid/v1",WHATSAPP_AUDIO_API_KEY:"key-local",WHATSAPP_AUDIO_STT_MODEL:"stt-test",WHATSAPP_AUDIO_TTS_MODEL:"tts-test",WHATSAPP_AUDIO_VOICE:"voz-test"};
  expect(readWhatsAppRuntimeConfig(audio)!.speech?.voice).toBe("voz-test");
  expect(()=>readWhatsAppRuntimeConfig({...audio,WHATSAPP_AUDIO_BASE_URL:"http://example.invalid/v1"})).toThrow("Configuración de WhatsApp inválida");
  expect(()=>readWhatsAppRuntimeConfig({...audio,WHATSAPP_AUDIO_API_KEY:""})).toThrow("Configuración de WhatsApp inválida");
 });
});
