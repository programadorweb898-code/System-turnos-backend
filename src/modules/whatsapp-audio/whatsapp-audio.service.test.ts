import {jest,describe,it,expect} from "@jest/globals";
import {createHash} from "node:crypto";
import {WhatsAppAudioService,type WhatsAppAudioConfig} from "./whatsapp-audio.service.js";
import {opusDurationSeconds} from "./opus.js";

// 200 ms de silencio, generado localmente con FFmpeg/libopus, no datos de clientes.
const voice=Buffer.from("T2dnUwACAAAAAAAAAADND7o1AAAAAAsQu20BE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAM0PujUBAAAAHiQulAE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAzAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgmAAAAAAAAzQ+6NQIAAABhJmmLCw8REhISEhISEhISeAvkwTbsxY2MSUaZpCaweAfJcifhROpV8fDA1d3pUmB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOB4B8l5yMlXwKISI/rvZ/NkwOA=","base64");
const hash=createHash("sha256").update(voice).digest("base64");
const cfg:WhatsAppAudioConfig={metaAccessToken:"meta-test",phoneNumberId:"123",graphVersion:"v27.0",provider:{baseUrl:"https://speech.example/v1",apiKey:"speech-test",sttModel:"stt-test",ttsModel:"tts-test",voice:"voice-test"}};
const payload={phoneNumberId:"123",mediaId:"456",mimeType:"audio/ogg; codecs=opus",sha256:hash};
const meta=(overrides={})=>Response.json({messaging_product:"whatsapp",id:"456",mime_type:"audio/ogg",sha256:hash,file_size:voice.length,url:"https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=456",...overrides});
const audio=(bytes:Buffer=voice,mime="audio/ogg")=>new Response(Uint8Array.from(bytes),{headers:{"content-type":mime}});
const mock=(...responses:Response[])=>{
 const request=jest.fn<typeof fetch>();responses.forEach(r=>request.mockResolvedValueOnce(r));
 return {request,service:new WhatsAppAudioService(cfg,request)};
};
describe("audio oficial WhatsApp",()=>{
 it("verifica un Ogg Opus real y rechaza clips por duración, truncados y estéreo",()=>{
  expect(opusDurationSeconds(voice,1)).toBeCloseTo(.2);
  expect(()=>opusDurationSeconds(voice,.1)).toThrow();
  expect(()=>opusDurationSeconds(voice.subarray(0,voice.length-1),1)).toThrow();
  const stereo=Buffer.from(voice);stereo[37]=2;
  expect(()=>opusDurationSeconds(stereo,1)).toThrow();
 });
 it("resuelve media por ID/número, verifica descarga y transcribe sin inventar confianza",async()=>{
  const {request,service}=mock(meta(),audio(),Response.json({text:"¿Tienen turno?",confidence:1,logprobs:[0]}));
  expect(await service.transcribe(payload)).toEqual({kind:"audio_transcript",text:"¿Tienen turno?"});
  expect(String(request.mock.calls[0][0])).toBe("https://graph.facebook.com/v27.0/456?phone_number_id=123");
  expect(String(request.mock.calls[1][0])).toContain("lookaside.fbsbx.com");
  expect(String(request.mock.calls[2][0])).toBe("https://speech.example/v1/audio/transcriptions");
  expect(request.mock.calls.map(c=>c[1]?.headers)).toEqual([{Authorization:"Bearer meta-test"},{Authorization:"Bearer meta-test"},{Authorization:"Bearer speech-test"}]);
  expect(request.mock.calls.every(c=>c[1]?.redirect==="error")).toBe(true);
  const form=request.mock.calls[2][1]?.body as FormData;
  expect(form.get("model")).toBe("stt-test");expect(form.get("language")).toBe("es");expect(form.get("response_format")).toBe("json");
  expect((form.get("file") as File).name).toBe("voice.ogg");expect(Buffer.from(await (form.get("file") as File).arrayBuffer())).toEqual(voice);
 });
 it.each([
  {url:"https://lookaside.fbsbx.com.evil.test/whatsapp_business/x"},
  {url:"http://lookaside.fbsbx.com/whatsapp_business/x"},
  {url:"https://lookaside.fbsbx.com@evil.test/whatsapp_business/x"},
  {url:"https://lookaside.fbsbx.com/private/"},
  {url:"https://lookaside.fbsbx.com:444/whatsapp_business/x"},
  {file_size:6*1024*1024},{id:"789"},{mime_type:"video/mp4"},{sha256:"a".repeat(64)}
 ])("rechaza metadata inválida antes de descargar: %j",async(overrides)=>{
  const {request,service}=mock(meta(overrides));await expect(service.transcribe(payload)).rejects.toMatchObject({code:"AUDIO_INVALID"});expect(request).toHaveBeenCalledTimes(1);
 });
 it("rechaza identidad ajena antes de cualquier red",async()=>{
  const {request,service}=mock();
  await expect(service.transcribe({...payload,phoneNumberId:"999"})).rejects.toMatchObject({code:"AUDIO_IDENTITY"});
  await expect(service.sendAudio({phoneNumberId:"999",recipient:"+5491112345678",audioText:"Hola"})).rejects.toMatchObject({code:"AUDIO_IDENTITY"});
  expect(request).not.toHaveBeenCalled();
 });
 it("rechaza MIME discordante, cuerpo alterado y redirección",async()=>{
  for(const body of [audio(voice,"audio/mpeg"),audio(Buffer.from("falso")),new Response(null,{status:302,headers:{location:"https://evil.test"}})]){
   const {request,service}=mock(meta(),body);await expect(service.transcribe(payload)).rejects.toBeDefined();expect(request).toHaveBeenCalledTimes(2);
  }
 });
 it("rechaza stream excesivo aunque no anuncie content-length",async()=>{
  const huge=new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(5*1024*1024+1));c.close();}}),{headers:{"content-type":"audio/ogg"}});
  const {request,service}=mock(meta(),huge);await expect(service.transcribe(payload)).rejects.toMatchObject({code:"AUDIO_INVALID"});expect(request).toHaveBeenCalledTimes(2);
 });
 it("no acepta proveedor sin configuración explícita segura",()=>{
  expect(()=>new WhatsAppAudioService({...cfg,provider:{...cfg.provider,baseUrl:"http://speech.example/v1"}})).toThrow();
  expect(()=>new WhatsAppAudioService({...cfg,provider:{...cfg.provider,apiKey:""}})).toThrow();
 });
 it("rechaza respuesta STT vacía/muy larga y oculta errores del proveedor",async()=>{
  for(const result of [Response.json({text:" "}),Response.json({text:"x".repeat(2001)}),new Response("secret-key",{status:401})]){
   const {service}=mock(meta(),audio(),result);await expect(service.transcribe(payload)).rejects.toHaveProperty("message","No se pudo procesar el audio. Continuá por texto.");
  }
 });
 it("sintetiza exactamente audioText y envía media por el número autorizado",async()=>{
  const {request,service}=mock(audio(),Response.json({id:"987"}),Response.json({messages:[{id:"wamid.audio-test"}]}));
  expect(await service.sendAudio({phoneNumberId:"123",recipient:"+5491112345678",audioText:"Turno reservado."})).toEqual({messageId:"wamid.audio-test"});
  expect(String(request.mock.calls[0][0])).toBe("https://speech.example/v1/audio/speech");
  expect(JSON.parse(request.mock.calls[0][1]?.body as string)).toEqual({model:"tts-test",voice:"voice-test",input:"Turno reservado.",response_format:"opus"});
  expect(String(request.mock.calls[1][0])).toBe("https://graph.facebook.com/v27.0/123/media");
  const form=request.mock.calls[1][1]?.body as FormData;expect(form.get("type")).toBe("audio/ogg");expect(form.get("messaging_product")).toBe("whatsapp");expect((form.get("file") as File).type).toBe("audio/ogg");
  expect(String(request.mock.calls[2][0])).toBe("https://graph.facebook.com/v27.0/123/messages");
  expect(JSON.parse(request.mock.calls[2][1]?.body as string)).toEqual({messaging_product:"whatsapp",recipient_type:"individual",to:"+5491112345678",type:"audio",audio:{id:"987",voice:true}});
 });
 it("no sube TTS de formato discordante, ni envía si falla upload",async()=>{
  for(const [responses,count] of [[[audio(voice,"audio/mpeg")],1],[[audio(),new Response("error",{status:503})],2]] as const){
   const {request,service}=mock(...responses);await expect(service.sendAudio({phoneNumberId:"123",recipient:"+5491112345678",audioText:"Turno reservado."})).rejects.toBeDefined();expect(request).toHaveBeenCalledTimes(count);
  }
 });
 it("distingue resultado incierto de envío sin repetir la llamada",async()=>{
  const {request,service}=mock(audio(),Response.json({id:"987"}),new Response("failed",{status:503}));
  await expect(service.sendAudio({phoneNumberId:"123",recipient:"+5491112345678",audioText:"Turno reservado."})).rejects.toMatchObject({code:"AUDIO_SEND_UNCERTAIN"});expect(request).toHaveBeenCalledTimes(3);
 });
});
