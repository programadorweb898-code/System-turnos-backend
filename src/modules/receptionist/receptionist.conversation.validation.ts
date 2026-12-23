import {z} from "zod";
import type {Input} from "./receptionist.conversation.types.js";
const uuid=z.string().uuid();
const text=(max:number)=>z.string().trim().min(1).max(max);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s=>{
  const d=new Date(s+"T00:00:00Z");return !Number.isNaN(d.valueOf())&&d.toISOString().slice(0,10)===s;
});
const instant=z.string().datetime({offset:true});
export const inputSchema=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("text"),text:text(2000)}),
  z.strictObject({kind:z.literal("audio_transcript"),text:text(2000),confidence:z.number().min(0).max(1).optional()})
]);
export const simulationSchema=z.strictObject({
  customerRef:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  phone:z.string().regex(/^\+[1-9]\d{7,14}$/),
  messageId:uuid,
  input:inputSchema
});
export const actionSchema=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("book"),serviceId:uuid,professionalId:uuid.optional(),startAt:instant,customerName:text(120)}),
  z.strictObject({kind:z.literal("cancel"),appointmentId:uuid}),
  z.strictObject({kind:z.literal("reschedule"),appointmentId:uuid,startAt:instant,professionalId:uuid.optional()})
]);
export const decisionSchema=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("services")}),
  z.strictObject({kind:z.literal("availability"),serviceId:uuid,date,professionalId:uuid.optional()}),
  z.strictObject({kind:z.literal("appointments")}),
  z.strictObject({kind:z.literal("business")}),
  z.strictObject({kind:z.literal("propose"),action:actionSchema}),
  z.strictObject({kind:z.literal("clarify"),reason:z.enum(["service","date","professional","name","appointment","intent","unsupported","details"])})
]);
export type Decision=z.infer<typeof decisionSchema>;
const normalized=(text:string)=>text.normalize("NFD").replace(/\p{M}/gu,"").trim().toLocaleLowerCase("es").replace(/[.!¡!]+$/u,"").trim();
export function isCertain(input:Input):boolean {
  return input.kind==="text"||(typeof input.confidence==="number"&&input.confidence>=0.85);
}
export function isAffirmative(input:Input):boolean{
  return isCertain(input)&&["confirmo","si, confirmo","confirmar"].includes(normalized(input.text));
}
export function isNegative(input:Input):boolean{
  return isCertain(input)&&["no","no confirmo","cancelar propuesta","no quiero","rechazo"].includes(normalized(input.text));
}
