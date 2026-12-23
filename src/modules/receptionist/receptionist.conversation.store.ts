import { randomUUID } from "node:crypto";
import {DataSource} from "typeorm";
import {AppDataSource} from "../../database/data-source.js";
import type {ReceptionistCustomerContext,Pending,Offer,HistoryEntry,ConversationResponse} from "./receptionist.conversation.types.js";
import {ReceptionistConversationError} from "./receptionist.conversation.types.js";
type ErrorBody={error:{code:string;message:string}};
export type StoredResult={status:number;body:ConversationResponse|ErrorBody};
export type Claim={
 kind:"claimed";conversationId:string;messageId:string;version:number;token:string;
 history:HistoryEntry[];previousPending:Pending|null;lastOffer:Offer|null;execution:boolean;
};
type Cached={kind:"cached";result:StoredResult};
type Row={
 id:string;phone:string;version:number;history:HistoryEntry[];pending:Pending|null;last_offer:Offer|null;
 active_message_id:string|null;active_token:string|null;active_execution:boolean;active_busy:boolean|null;
};
type Event={fingerprint:string;previous_pending:Pending|null;status_code:number|null;response:StoredResult["body"]|null};
const conflict=(code:string,message:string)=>new ReceptionistConversationError(409,code,message);
const json=(value:unknown)=>value===null?null:JSON.stringify(value);
const LEASE_SECONDS=90;
export class ReceptionistStore{
 constructor(private readonly db:DataSource=AppDataSource){}
 async claim(ctx:ReceptionistCustomerContext,messageId:string,fingerprint:string,affirmative:boolean):Promise<Claim|Cached>{
  return this.db.transaction(async tx=>{
   await tx.query(`INSERT INTO receptionist_conversations (tenant_id,channel,customer_key,phone)
      VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,channel,customer_key) DO NOTHING`,[ctx.tenantId,ctx.channel,ctx.customerKey,ctx.phone]);
   const [row]:Row[]=await tx.query(`SELECT *, active_until>clock_timestamp() AS active_busy
      FROM receptionist_conversations WHERE tenant_id=$1 AND channel=$2 AND customer_key=$3 FOR UPDATE`,[ctx.tenantId,ctx.channel,ctx.customerKey]);
   if(row.phone!==ctx.phone)throw conflict("CUSTOMER_IDENTITY_CONFLICT","El identificador de prueba ya está vinculado a otro teléfono.");
   const [event]:Event[]=await tx.query("SELECT * FROM receptionist_events WHERE conversation_id=$1 AND message_id=$2",[row.id,messageId]);
   if(event&&event.fingerprint!==fingerprint)throw conflict("MESSAGE_ID_CONFLICT","El identificador del mensaje ya se usó con otro contenido.");
   if(event?.status_code!==null&&event?.status_code!==undefined&&event.response!==null){
    return {kind:"cached",result:{status:event.status_code,body:event.response}};
   }
   const token=randomUUID();
   if(row.active_message_id){
    if(row.active_busy)throw conflict("CONVERSATION_BUSY","Hay otro mensaje en proceso. Reintentá con el mismo identificador si corresponde.");
    if(row.active_message_id===messageId&&event){
     await tx.query(`UPDATE receptionist_conversations SET active_token=$2,
        active_until=clock_timestamp()+interval '${LEASE_SECONDS} seconds',updated_at=now() WHERE id=$1`,[row.id,token]);
     return {kind:"claimed",conversationId:row.id,messageId,version:row.version,token,history:row.history,
      previousPending:event.previous_pending,lastOffer:row.last_offer,execution:row.active_execution};
    }
    if(row.active_execution)throw conflict("CONFIRMATION_RECOVERY_REQUIRED","Primero reintentá el mismo mensaje de confirmación pendiente.");
    // Un evento de lectura vencido nunca puede sobrescribir el nuevo
    // mensaje. Registrar el error para reintentos con el mismo digest.
    await tx.query(`UPDATE receptionist_events SET status_code=409,response=$3::jsonb,
      previous_pending=NULL,finished_at=now() WHERE conversation_id=$1 AND message_id=$2 AND status_code IS NULL`,
      [row.id,row.active_message_id,json({error:{code:"MESSAGE_SUPERSEDED",message:"El mensaje fue reemplazado por una nueva consulta."}})]);
   }
   if(event)throw conflict("MESSAGE_SUPERSEDED","El mensaje ya no está en proceso.");
   const execution=affirmative&&!!row.pending;
   await tx.query(`INSERT INTO receptionist_events (conversation_id,message_id,fingerprint,previous_pending)
    VALUES ($1,$2,$3,$4::jsonb)`,[row.id,messageId,fingerprint,json(row.pending)]);
   // Cualquier mensaje consume/invalida la propuesta anterior. Una
   // confirmación se recupera sólo con la copia inmutable del evento.
   await tx.query(`UPDATE receptionist_conversations SET version=version+1,
    pending=NULL,active_message_id=$2,active_token=$3,
    active_until=clock_timestamp()+interval '${LEASE_SECONDS} seconds',active_execution=$4,updated_at=now()
    WHERE id=$1`,[row.id,messageId,token,execution]);
   return {kind:"claimed",conversationId:row.id,messageId,version:row.version+1,token,history:row.history,
    previousPending:row.pending,lastOffer:row.last_offer,execution};
  });
 }
 async finish(claim:Claim,result:StoredResult,pending:Pending|null,lastOffer:Offer|null,history:HistoryEntry[]):Promise<StoredResult>{
   return this.db.transaction(async tx=>{
    const [row]:Row[]=await tx.query("SELECT * FROM receptionist_conversations WHERE id=$1 FOR UPDATE",[claim.conversationId]);
    if(!row||row.version!==claim.version||row.active_message_id!==claim.messageId||row.active_token!==claim.token){
      const [finished]:Event[]=await tx.query("SELECT * FROM receptionist_events WHERE conversation_id=$1 AND message_id=$2",[claim.conversationId,claim.messageId]);
      // Si otro token completó/reemplazó el mismo evento, devolver el
      // resultado almacenado en lugar de una respuesta divergente.
      if(finished?.status_code!=null&&finished.response!==null)return {status:finished.status_code,body:finished.response};
      throw conflict("MESSAGE_SUPERSEDED","La conversación cambió. Reintentá el mismo mensaje.");
    }
    await tx.query(`UPDATE receptionist_events SET response=$3::jsonb,status_code=$4,
       finished_at=now(),previous_pending=NULL WHERE conversation_id=$1 AND message_id=$2`,
      [claim.conversationId,claim.messageId,json(result.body),result.status]);
    await tx.query(`UPDATE receptionist_conversations SET pending=$2::jsonb,last_offer=$3::jsonb,history=$4::jsonb,
      active_message_id=NULL,active_token=NULL,active_until=NULL,active_execution=false,updated_at=now()
      WHERE id=$1`,[claim.conversationId,json(pending),json(lastOffer),json(history.slice(-12))]);
    return result;
   });
 }
 async release(claim:Claim):Promise<void>{
  // Tras un error incierto se permite reintentar inmediatamente el mismo
  // evento. En confirmación, el bloqueo de otros eventos persiste.
  await this.db.query(`UPDATE receptionist_conversations SET active_until=clock_timestamp()
    WHERE id=$1 AND active_message_id=$2 AND active_token=$3 AND version=$4`,
    [claim.conversationId,claim.messageId,claim.token,claim.version]);
 }
}
