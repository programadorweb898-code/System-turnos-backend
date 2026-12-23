import {createHash,randomUUID} from "node:crypto";
import type {AppointmentView,Business,ConversationResponse,HistoryEntry,Input,InterpretationContext,Offer,Pending,ReceptionistAction,ReceptionistCustomerContext,ReceptionistDomain,ReceptionistInterpreter,ServiceView,Slot} from "./receptionist.conversation.types.js";
import {ReceptionistConversationError} from "./receptionist.conversation.types.js";
import {decisionSchema,isAffirmative,isCertain,isNegative,type Decision} from "./receptionist.conversation.validation.js";
import {ReceptionistStore,type Claim,type StoredResult} from "./receptionist.conversation.store.js";
import {configuredReceptionistInterpreter} from "./receptionist.interpreter.js";

export type ReceptionistDependencies={domain:ReceptionistDomain;interpreter?:ReceptionistInterpreter;store?:ReceptionistStore};
type Reply={text:string;pending?:Pending|null;lastOffer?:Offer|null;appointment?:AppointmentView};
const NOT_AVAILABLE="El recepcionista no está disponible por ahora. Intentalo nuevamente.";
const providerError=()=>new ReceptionistConversationError(503,"RECEPTIONIST_PROVIDER_UNAVAILABLE",NOT_AVAILABLE);
const body=(e:ReceptionistConversationError)=>({error:{code:e.code,message:e.message}});
const sameInstant=(a:string,b:string)=>Date.parse(a)===Date.parse(b);
const activeAppointment=(a:AppointmentView)=>["PENDING","CONFIRMED"].includes(a.status)&&Date.parse(a.startAt)>Date.now();
const ownAppointment=(appointments:AppointmentView[],id:string)=>appointments.find(a=>a.id===id);
const clean=(text:string)=>text.normalize("NFD").replace(/\p{M}/gu,"").toLocaleLowerCase("es").match(/[\p{L}\p{N}]+/gu)?.join(" ")??"";
const containsName=(name:string,context:InterpretationContext)=>{
 const normalized=clean(name);
 if(!normalized)return false;
 return [context.message,...context.history.filter(h=>h.role==="user").map(h=>h.content)]
   .some(text=>(" "+clean(text)+" ").includes(" "+normalized+" "));
};
function localDate(instant:string|Date,timezone:string){
 const p=new Intl.DateTimeFormat("en-CA",{timeZone:timezone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(instant));
 return ["year","month","day"].map(k=>p.find(x=>x.type===k)?.value).join("-");
}
function localTime(instant:string,timezone:string){
 return new Intl.DateTimeFormat("es-AR",{timeZone:timezone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZoneName:"shortOffset"}).format(new Date(instant));
}
const statusLabels:Record<string,string>={PENDING:"Pendiente",CONFIRMED:"Confirmado",CANCELLED:"Cancelado",COMPLETED:"Completado",NO_SHOW:"Ausente"};
function appointmentSummary(a:AppointmentView,business:Business,services:ServiceView[]){
 return (services.find(s=>s.id===a.serviceId)?.name??"Turno")+" — "+localTime(a.startAt,business.timezone)+" a "+localTime(a.endAt,business.timezone)+" ("+(statusLabels[a.status]??"Estado no disponible")+")";
}
const clarifyText:Record<string,string>={
 service:"¿Qué servicio querés reservar? Puedo mostrarte los servicios disponibles.",
 date:"¿Para qué fecha querés consultar horarios?",
 professional:"¿Preferís algún profesional o cualquiera que esté disponible?",
 name:"¿Me indicás tu nombre para la reserva?",
 appointment:"¿Qué turno querés cambiar o cancelar? Puedo mostrarte tus turnos.",
 intent:"¿Querés consultar horarios, reservar, cancelar o reprogramar un turno?",
 unsupported:"Sólo puedo ayudarte con la agenda y los servicios de este negocio.",
 details:"¿Podés aclarar qué servicio, turno o fecha necesitás?"
};
function knownDomainError(e:unknown):{status:number;code:string}|null{
 if(!e||typeof e!=="object")return null;
 const value=e as {status?:unknown;code?:unknown};
 if(typeof value.status==="number"&&typeof value.code==="string"&&
    [400,404,409,503].includes(value.status)&&["INVALID_REQUEST","NOT_FOUND","APPOINTMENT_CONFLICT","APPOINTMENT_UNAVAILABLE","APPOINTMENT_STATE","OPERATION_CONFLICT","BOOKING_UNAVAILABLE"].includes(value.code))
  return {status:value.status,code:value.code};
 return null;
}
function domainText(e:{status:number;code:string}):string{
 if(e.status===404)return "No encontré ese servicio o un turno propio válido. Consultemos nuevamente.";
 if(e.code==="APPOINTMENT_STATE")return "Ese turno ya no admite cambios. Consultemos tus turnos.";
 if(e.status===409)return "No pude realizar el cambio: el horario o el turno ya no está disponible. Consultemos nuevamente; no se modificó ningún turno desde esta solicitud.";
 return "No pude realizar la operación con esos datos. Revisemos el servicio y el horario.";
}
function makeOffer(serviceId:string,date:string,professionalId:string|undefined,slots:Slot[]):Offer{
 return {serviceId,date,...(professionalId?{professionalId}:{}),
  slots:slots.filter(slot=>slot.professionals.length>0).slice(0,8).map(slot=>({...slot,professionals:slot.professionals.slice(0,4)}))};
}
function showOffer(offer:Offer,business:Business,service:ServiceView):string{
 if(!offer.slots.length)return "No encontré horarios disponibles para "+service.name+" el "+offer.date+". ¿Consultamos otra fecha?";
 return "Horarios disponibles para "+service.name+" ("+service.duration+" min) el "+offer.date+":\n"+
 offer.slots.map(s=>"• "+localTime(s.startAt,business.timezone)+" a "+localTime(s.endAt,business.timezone)+" — "+s.professionals.map(p=>p.name).join(", ")).join("\n")+
 "\nElegí el horario que prefieras. La disponibilidad se vuelve a verificar antes de reservar.";
}
export function messageFingerprint(ctx:ReceptionistCustomerContext,input:Input,rawText=input.text):string{
 return createHash("sha256").update(JSON.stringify([ctx.channel,ctx.customerKey,ctx.phone,input.kind,rawText,input.kind==="audio_transcript"?input.confidence??null:null])).digest("hex");
}
export class ReceptionistConversationService{
 private readonly interpreter:ReceptionistInterpreter;
 private readonly store:ReceptionistStore;
 constructor(private readonly deps:ReceptionistDependencies){
  this.interpreter=deps.interpreter??configuredReceptionistInterpreter();
  this.store=deps.store??new ReceptionistStore();
 }
 async process(ctx:ReceptionistCustomerContext,messageId:string,input:Input,fingerprint=messageFingerprint(ctx,input)):Promise<StoredResult>{
  messageId=messageId.toLowerCase();
  let claim:Claim|undefined;
  try{
   const acquired=await this.store.claim(ctx,messageId,fingerprint,isAffirmative(input));
   if(acquired.kind==="cached")return acquired.result;
   claim=acquired;
   if(claim.execution){
    if(!claim.previousPending)throw new Error("Invalid confirmation state");
    let appointment:AppointmentView;
    try{
     appointment=await this.deps.domain.execute(ctx,claim.previousPending.action,claim.previousPending.operationId);
    }catch(e){
     const domain=knownDomainError(e);
     if(domain&&domain.status!==503)return await this.save(claim,input,{text:domainText(domain),pending:null,lastOffer:null});
     // Un fallo incierto de persistencia/servicio no equivale a fracaso
     // confirmado. Reintentar el MISMO evento/operationId recupera ledger.
     throw new ReceptionistConversationError(503,"CONFIRMATION_RETRY_REQUIRED","No pude verificar el resultado todavía. Reintentá exactamente el mismo mensaje de confirmación.");
    }
    const p=claim.previousPending;
    if(!appointment?.id||!appointment.startAt||!appointment.endAt||
       (p.action.kind==="cancel"?appointment.status!=="CANCELLED":!["PENDING","CONFIRMED"].includes(appointment.status)))
     throw new ReceptionistConversationError(503,"CONFIRMATION_RETRY_REQUIRED","No pude verificar el resultado todavía. Reintentá exactamente el mismo mensaje.");
    const verb=p.action.kind==="book"?(appointment.status==="CONFIRMED"?"Turno reservado":"Turno pendiente"):p.action.kind==="cancel"?"Turno cancelado":"Turno reprogramado";
    return await this.save(claim,input,{text:verb+": "+(p.serviceName??"Turno")+" — "+localTime(appointment.startAt,p.timezone)+" a "+localTime(appointment.endAt,p.timezone)+".",appointment,pending:null,lastOffer:null});
   }
   // Algunos proveedores STT no devuelven confianza calibrada. Su texto
   // permite consultar/proponer, pero jamás autoriza una mutación. No
   // fabricamos confianza ni interpretamos una confirmación con el LLM.
   const unscoredAudio=input.kind==="audio_transcript"&&input.confidence===undefined;
   if(!isCertain(input)&&!unscoredAudio)return await this.save(claim,input,{text:"No entendí con suficiente claridad la nota de voz. Repetí el pedido o escribilo; no se modificó ningún turno.",pending:null,lastOffer:null});
   if(unscoredAudio){
    const asText={kind:"text" as const,text:input.text};
    if(isNegative(asText))return await this.save(claim,input,{text:"De acuerdo, dejé sin efecto la propuesta. No se modificó ningún turno.",pending:null,lastOffer:null});
    if(isAffirmative(asText)){
     const previous=claim.previousPending;
     if(!previous)return await this.save(claim,input,{text:"No hay ninguna propuesta pendiente para confirmar. Primero consultemos el servicio o el turno que querés gestionar.",pending:null,lastOffer:null});
     const text=previous.confirmationText+" Para confirmar esta propuesta, escribí «confirmo» por texto. Todavía no se modificó ningún turno.";
     return await this.save(claim,input,{text,pending:previous,lastOffer:claim.lastOffer});
    }
   }
   if(isNegative(input))return await this.save(claim,input,{text:"De acuerdo, dejé sin efecto la propuesta. No se modificó ningún turno.",pending:null,lastOffer:null});
   if(isAffirmative(input))return await this.save(claim,input,{text:"No hay ninguna propuesta pendiente para confirmar. Primero consultemos el servicio o el turno que querés gestionar.",pending:null,lastOffer:null});
   let reply:Reply;
   try{
    const business=await this.deps.domain.getBusiness(ctx);
    const services=(await this.deps.domain.listServices(ctx)).slice(0,30);
    const appointments=(await this.deps.domain.listMyAppointments(ctx)).slice(0,30);
    const modelContext:InterpretationContext={business,localDate:localDate(new Date(),business.timezone),message:input.text,
      services,appointments:appointments.map(({customerName:_name,...a})=>a),history:claim.history.slice(-12),
      lastOffer:claim.lastOffer,previousProposal:claim.previousPending?{action:claim.previousPending.action,confirmationText:claim.previousPending.confirmationText}:null};
    let decision:Decision;
    try{decision=decisionSchema.parse(await this.interpreter.interpret(modelContext))}
    catch{throw providerError();}
    reply=await this.decide(ctx,decision,modelContext,appointments);
   }catch(e){
    const domain=knownDomainError(e);
    if(domain&&domain.status!==503)return await this.save(claim,input,{text:domainText(domain),pending:null,lastOffer:null});
    const error=e instanceof ReceptionistConversationError?e:new ReceptionistConversationError(503,"RECEPTIONIST_UNAVAILABLE",NOT_AVAILABLE);
    if(error.status===503){
     // Falló una lectura o el modelo; no hubo mutaciones. Guardar el error
     // para dedup y dejar sin efecto cualquier propuesta anterior.
     return await this.store.finish(claim,{status:503,body:body(error)},null,null,this.history(claim,input,error.message));
    }
    throw error;
   }
   if(unscoredAudio&&reply.pending){
    reply.text+=" Confirmá por texto; la nota de voz no tiene confianza de transcripción verificada.";
    reply.pending={...reply.pending,confirmationText:reply.text};
   }
   return await this.save(claim,input,reply);
  }catch(e){
   if(claim){try{await this.store.release(claim)}catch{/* el lease vence por sí solo */}}
   if(e instanceof ReceptionistConversationError)throw e;
   if(claim?.execution)throw new ReceptionistConversationError(503,"CONFIRMATION_RETRY_REQUIRED","No pude verificar el resultado todavía. Reintentá exactamente el mismo mensaje.");
   throw new ReceptionistConversationError(503,"RECEPTIONIST_UNAVAILABLE",NOT_AVAILABLE);
  }
 }
 private async decide(ctx:ReceptionistCustomerContext,decision:Decision,model:InterpretationContext,appointments:AppointmentView[]):Promise<Reply>{
  const {business,services,lastOffer}=model;
  if(decision.kind==="business")return {text:"Estás hablando con el asistente de "+business.name+". ¿Querés consultar servicios o reservar un turno?",pending:null};
  if(decision.kind==="services")return {text:services.length?"Servicios disponibles:\n"+services.map(s=>"• "+s.name+" — "+s.duration+" min"+(s.price?" · precio informativo: "+s.price:"")).join("\n"):"Por ahora no hay servicios disponibles.",pending:null};
  if(decision.kind==="appointments")return {text:appointments.length?"Tus turnos:\n"+appointments.map(a=>"• "+appointmentSummary(a,business,services)).join("\n")+"\n¿Cuál querés gestionar?":"No encontré turnos propios en este negocio.",pending:null};
  if(decision.kind==="clarify")return {text:clarifyText[decision.reason],pending:null};
  if(decision.kind==="availability"){
   const service=services.find(s=>s.id===decision.serviceId);
   if(!service)return {text:clarifyText.service,pending:null,lastOffer:null};
   // Un profesional solicitado debe pertenecer a un resultado ofrecido
   // previamente. Si nunca se mostró, se consultan opciones del servicio
   // sin permitir que el modelo invente su identidad.
   if(decision.professionalId&&!lastOffer?.slots.some(s=>s.professionals.some(p=>p.id===decision.professionalId))&&
      !appointments.some(a=>a.professionalId===decision.professionalId))
     return {text:clarifyText.professional,pending:null};
   const offer=makeOffer(service.id,decision.date,decision.professionalId,
    await this.deps.domain.getAvailability(ctx,{serviceId:service.id,date:decision.date,...(decision.professionalId?{professionalId:decision.professionalId}:{})}));
   return {text:showOffer(offer,business,service),lastOffer:offer,pending:null};
  }
  let action:ReceptionistAction=decision.action;
  const appointment=action.kind==="book"?undefined:ownAppointment(appointments,action.appointmentId);
  if(action.kind!=="book"&&(!appointment||!activeAppointment(appointment)))return {text:clarifyText.appointment,pending:null,lastOffer:null};
  const service=services.find(s=>s.id===(action.kind==="book"?action.serviceId:appointment?.serviceId));
  if(action.kind==="cancel"){
   const summary="Cancelar "+appointmentSummary(appointment!,business,services)+".";
   return this.propose(action,summary,business.timezone,service?.name,null);
  }
  if(!service)return {text:clarifyText.service,pending:null,lastOffer:null};
  if(action.kind==="book"&&!containsName(action.customerName,model))return {text:clarifyText.name,pending:null};
  const date=localDate(action.startAt,business.timezone);
  const requested=action.professionalId??(action.kind==="reschedule"?appointment?.professionalId:undefined);
  const offered=lastOffer?.serviceId===service.id&&lastOffer.date===date?
    lastOffer.slots.find(s=>sameInstant(s.startAt,action.kind==="cancel"?"":action.startAt)&&
      (!requested||s.professionals.some(p=>p.id===requested))):undefined;
  // Una propuesta nunca utiliza una hora no ofrecida; consultar en motor
  // y mostrar alternativas permite al usuario escoger explícitamente.
  if(!offered){
   const offer=makeOffer(service.id,date,undefined,await this.deps.domain.getAvailability(ctx,{serviceId:service.id,date}));
   return {text:showOffer(offer,business,service),pending:null,lastOffer:offer};
  }
  const selectedProfessional=requested??lastOffer?.professionalId;
  const available=await this.deps.domain.getAvailability(ctx,{serviceId:service.id,date,...(selectedProfessional?{professionalId:selectedProfessional}:{})});
  const fresh=makeOffer(service.id,date,selectedProfessional,available);
  const slot=available.find(s=>sameInstant(s.startAt,action.kind==="cancel"?"":action.startAt)&&(!selectedProfessional||s.professionals.some(p=>p.id===selectedProfessional)));
  if(!slot)return {text:"Ese horario ya no está disponible. "+showOffer(fresh,business,service),pending:null,lastOffer:fresh};
  action={...action,startAt:slot.startAt,...(selectedProfessional?{professionalId:selectedProfessional}:{})};
  const label=selectedProfessional?slot.professionals.find(p=>p.id===selectedProfessional)?.name:"Cualquier profesional disponible";
  const when=localTime(slot.startAt,business.timezone)+" a "+localTime(slot.endAt,business.timezone);
  const summary=action.kind==="book"?
    "Reservar "+service.name+" para "+action.customerName+" — "+when+", "+(label??"profesional disponible")+".":
    "Reprogramar "+appointmentSummary(appointment!,business,services)+" → "+when+", "+(label??"profesional disponible")+".";
  return this.propose(action,summary,business.timezone,service.name,fresh);
 }
 private propose(action:ReceptionistAction,summary:string,timezone:string,serviceName:string|undefined,lastOffer:Offer|null):Reply{
  const text=summary+" ¿Confirmás? Enviá únicamente «confirmo» en un mensaje nuevo.";
  return {text,pending:{operationId:randomUUID(),action,confirmationText:text,timezone,...(serviceName?{serviceName}:{})},lastOffer};
 }
 private history(claim:Claim,input:Input,text:string):HistoryEntry[]{
  return [...claim.history,{role:"user" as const,content:input.text.slice(0,2000)},{role:"assistant" as const,content:text.slice(0,2500)}].slice(-12);
 }
 private async save(claim:Claim,input:Input,reply:Reply):Promise<StoredResult>{
  const response:ConversationResponse={messageId:claim.messageId,conversationId:claim.conversationId,version:claim.version,
    text:reply.text,audioText:reply.text,pending:reply.pending??null,...(reply.appointment?{appointment:reply.appointment}:{})};
  return this.store.finish(claim,{status:200,body:response},reply.pending??null,reply.lastOffer===undefined?claim.lastOffer:reply.lastOffer,this.history(claim,input,reply.text));
 }
}
