export type ReceptionistCustomerContext = {
  tenantId: string; channel: "simulator" | "whatsapp"; customerKey: string; phone: string;
};
export type ReceptionistAction =
  | {kind:"book";serviceId:string;professionalId?:string;startAt:string;customerName:string}
  | {kind:"cancel";appointmentId:string}
  | {kind:"reschedule";appointmentId:string;startAt:string;professionalId?:string};
export type Business = {name:string;timezone:string};
export type ServiceView = {id:string;name:string;duration:number;price?:string|null};
export type Slot = {startAt:string;endAt:string;professionals:Array<{id:string;name:string}>};
export type AppointmentView = {
  id:string;serviceId:string;professionalId:string;startAt:string;endAt:string;status:string;customerName:string;
};
export interface ReceptionistDomain {
  getBusiness(ctx:ReceptionistCustomerContext):Promise<Business>;
  listServices(ctx:ReceptionistCustomerContext):Promise<ServiceView[]>;
  getAvailability(ctx:ReceptionistCustomerContext,query:{serviceId:string;date:string;professionalId?:string}):Promise<Slot[]>;
  listMyAppointments(ctx:ReceptionistCustomerContext):Promise<AppointmentView[]>;
  execute(ctx:ReceptionistCustomerContext,action:ReceptionistAction,operationId:string):Promise<AppointmentView>;
}
export type Input = {kind:"text";text:string}|{kind:"audio_transcript";text:string;confidence?:number};
export type Pending = {operationId:string;action:ReceptionistAction;confirmationText:string;timezone:string;serviceName?:string};
export type Offer = {serviceId:string;date:string;professionalId?:string;slots:Slot[]};
export type HistoryEntry = {role:"user"|"assistant";content:string};
export type InterpretationContext = {
  business:Business;localDate:string;message:string;
  services:ServiceView[];appointments:Array<Omit<AppointmentView,"customerName">>;
  history:HistoryEntry[];previousProposal?:Pick<Pending,"action"|"confirmationText">|null;lastOffer:Offer|null;
};
export interface ReceptionistInterpreter { interpret(input:InterpretationContext):Promise<unknown> }
export type ConversationResponse = {
  messageId:string;conversationId:string;version:number;text:string;audioText:string;
  pending:Pending|null;appointment?:AppointmentView;
};
export class ReceptionistConversationError extends Error {
  constructor(public readonly status:number,public readonly code:string,message:string){super(message);}
}
