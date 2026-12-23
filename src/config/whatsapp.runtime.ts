import {env} from "./env.js";
import {readWhatsAppRuntimeConfig} from "./whatsapp.config.js";
import type {WhatsAppAccountResolver} from "../modules/whatsapp/whatsapp.types.js";
import {WhatsAppWorker} from "../modules/whatsapp/whatsapp.worker.js";
import {WhatsAppAudioService} from "../modules/whatsapp-audio/whatsapp-audio.service.js";
import {ReceptionistConversationService} from "../modules/receptionist/receptionist.conversation.service.js";
import {ReceptionistBookingService} from "../modules/receptionist/receptionist.booking.service.js";
import {createWhatsAppWebhookRouter} from "../modules/whatsapp/whatsapp.routes.js";

export function createConfiguredWhatsAppRuntime(source:NodeJS.ProcessEnv=process.env){
 const config=readWhatsAppRuntimeConfig(source,env.nodeEnv);
 if(!config)return undefined;
 const resolveAccount:WhatsAppAccountResolver=async phoneNumberId=>config.accounts.get(phoneNumberId);
 const speech=config.speech;
 const conversation=new ReceptionistConversationService({domain:new ReceptionistBookingService()});
 const worker=new WhatsAppWorker({resolveAccount,conversation,
  ...(speech?{audioFor:account=>new WhatsAppAudioService({
   metaAccessToken:account.accessToken,phoneNumberId:account.phoneNumberId,
   graphVersion:account.graphVersion,provider:speech
  })}:{})
 });
 const webhook:Parameters<typeof createWhatsAppWebhookRouter>[0]={
  verifyToken:config.verifyToken,appSecret:config.appSecret,resolveAccount
 };
 return {webhook,worker};
}

/** No inicia antes de tener la BD; un solo ciclo activo por proceso. */
export function startWhatsAppWorker(worker:Pick<WhatsAppWorker,"runOnce">,intervalMs=1000){
 let stopped=false,timer:ReturnType<typeof setTimeout>|undefined,active:Promise<void>=Promise.resolve();
 const schedule=(delay=intervalMs)=>{if(!stopped)timer=setTimeout(run,delay);};
 const run=()=>{
  if(stopped)return;
  active=(async()=>{
   let didWork=false;
   try{didWork=await worker.runOnce();}
   catch{console.warn("Worker de WhatsApp: error temporal procesando la cola.");}
   finally{schedule(didWork?0:intervalMs);}
  })();
 };
 schedule();
 return async()=>{stopped=true;if(timer)clearTimeout(timer);await active;};
}
