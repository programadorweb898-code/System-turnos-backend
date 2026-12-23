import {DataSource} from "typeorm";
import {randomUUID} from "node:crypto";
import {AppDataSource} from "../../database/data-source.js";
import type {InboundMessage} from "./whatsapp.types.js";

export const PROCESS_LIMIT=5, SEND_LIMIT=5;
const LEASE_SECONDS=180;
type Stage="process"|"text"|"audio";
type State="pending"|"processing"|"ready"|"sending"|"sent"|"failed"|"uncertain";
export interface InboxRow{
  id:string;tenant_id:string;phone_number_id:string;waba_id:string;sender:string;wamid:string;
  message_at:Date;kind:"text"|"audio";input_text:string|null;media_id:string|null;mime_type:string|null;sha256:string|null;
  transcript:string|null;confidence:number|null;state:State;audio_state:State|"none";
  response_text:string|null;audio_text:string|null;process_attempts:number;send_attempts:number;
}
export type Claim=InboxRow&{stage:Stage;lease_token:string};
export class WhatsAppStore{
  constructor(private readonly ds:DataSource=AppDataSource){}
  async enqueue(events:InboundMessage[]):Promise<void>{
    await this.ds.transaction(async tx=>{
      for(const e of events){
        await tx.query(`INSERT INTO whatsapp_inbox(id,tenant_id,phone_number_id,waba_id,sender,wamid,message_at,kind,input_text,media_id,mime_type,sha256)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(phone_number_id,wamid) DO NOTHING`,
        [e.id,e.tenantId,e.phoneNumberId,e.wabaId,e.sender,e.wamid,e.messageAt,e.kind,e.text??null,e.mediaId??null,e.mimeType??null,e.sha256??null]);
      }
    });
  }

  async claim():Promise<Claim|undefined>{
    return this.ds.transaction(async tx=>{
      // Un envío que pudo haber llegado a Meta no se reenvía automáticamente
      // si el proceso murió antes de registrar respuesta. Queda auditable.
      await tx.query(`UPDATE whatsapp_inbox SET state='uncertain',lease_token=NULL,lease_until=NULL,error_code='TEXT_DELIVERY_UNCERTAIN',updated_at=now()
        WHERE state='sending' AND lease_until<=now()`);
      await tx.query(`UPDATE whatsapp_inbox SET audio_state='uncertain',lease_token=NULL,lease_until=NULL,error_code='AUDIO_DELIVERY_UNCERTAIN',updated_at=now()
        WHERE state='sent' AND audio_state='sending' AND lease_until<=now()`);
      await tx.query(`UPDATE whatsapp_inbox SET state='failed',lease_token=NULL,lease_until=NULL,error_code='PROCESS_LIMIT',updated_at=now()
        WHERE state='processing' AND lease_until<=now() AND process_attempts >= $1`,[PROCESS_LIMIT]);
      const [row]=await tx.query(`SELECT q.* FROM whatsapp_inbox q WHERE q.next_attempt_at<=now() AND
        ((q.state='pending' AND q.process_attempts<$1) OR
         (q.state='processing' AND q.lease_until<=now() AND q.process_attempts<$1) OR
         (q.state='ready' AND q.send_attempts<$2) OR
         (q.state='sent' AND q.audio_state='pending'))
        AND NOT EXISTS(SELECT 1 FROM whatsapp_inbox p WHERE p.tenant_id=q.tenant_id AND p.sender=q.sender AND p.seq<q.seq
          AND (p.state IN ('pending','processing','ready','sending')
            OR (p.state='sent' AND p.audio_state IN ('pending','sending'))))
        ORDER BY q.seq LIMIT 1 FOR UPDATE SKIP LOCKED`,[PROCESS_LIMIT,SEND_LIMIT]);
      if(!row)return undefined;
      const stage:Stage=row.state==="ready"?"text":row.state==="sent"?"audio":"process";
      const lease=randomUUID();
      await tx.query(`UPDATE whatsapp_inbox SET
        state=CASE WHEN $2='process' THEN 'processing' WHEN $2='text' THEN 'sending' ELSE state END,
        audio_state=CASE WHEN $2='audio' THEN 'sending' ELSE audio_state END,
        process_attempts=process_attempts+CASE WHEN $2='process' THEN 1 ELSE 0 END,
        send_attempts=send_attempts+CASE WHEN $2='text' THEN 1 ELSE 0 END,
        lease_token=$3, lease_until=now()+($4*interval '1 second'),updated_at=now()
        WHERE id=$1`,[row.id,stage,lease,LEASE_SECONDS]);
      return {...row,stage,lease_token:lease,process_attempts:row.process_attempts+(stage==="process"?1:0),send_attempts:row.send_attempts+(stage==="text"?1:0)};
    });
  }

  async saveTranscript(c:Claim,text:string,confidence?:number):Promise<boolean>{
    const [rows]=await this.ds.query(`UPDATE whatsapp_inbox SET transcript=$3,confidence=$4,updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND state='processing' AND lease_until>now() RETURNING id`,
      [c.id,c.lease_token,text,confidence??null]);
    return rows.length>0;
  }

  async ready(c:Claim,text:string,audio:string|null,proposalPending=false):Promise<void>{
    await this.ds.query(`UPDATE whatsapp_inbox SET state='ready',response_text=$3,audio_text=$4,proposal_pending=$5,
      lease_token=NULL,lease_until=NULL,next_attempt_at=now(),updated_at=now(),error_code=NULL
      WHERE id=$1 AND lease_token=$2 AND state='processing'`,[c.id,c.lease_token,text,audio,proposalPending]);
  }

  async hasDeliveredProposal(c:Claim):Promise<boolean>{
    // Una afirmación sólo puede referirse a la propuesta inmediatamente
    // anterior del cliente, aceptada por Meta antes del segundo de la
    // afirmación. Reordenamientos o confirmación coincidente se rechazan.
    const [row]=await this.ds.query(`SELECT (state='sent' AND proposal_pending AND outbound_wamid IS NOT NULL
      AND text_sent_at IS NOT NULL AND message_at<$4 AND date_trunc('second',text_sent_at)<$4) AS ok
      FROM whatsapp_inbox WHERE tenant_id=$1 AND sender=$2
      AND seq<(SELECT seq FROM whatsapp_inbox WHERE id=$3) ORDER BY seq DESC LIMIT 1`,
      [c.tenant_id,c.sender,c.id,c.message_at]);
    return row?.ok===true;
  }

  async processFailed(c:Claim,code:string,retry=true):Promise<void>{
    const again=retry&&c.process_attempts<PROCESS_LIMIT;
    await this.ds.query(`UPDATE whatsapp_inbox SET state=$3,error_code=$4,
      lease_token=NULL,lease_until=NULL,next_attempt_at=now()+($5*interval '1 second'),updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND state='processing'`,
      [c.id,c.lease_token,again?"pending":"failed",code,again?Math.min(60,2**c.process_attempts):0]);
  }
  async sent(c:Claim,externalId:string):Promise<void>{
    await this.ds.query(`UPDATE whatsapp_inbox SET state='sent',outbound_wamid=$3,text_sent_at=now(),
      audio_state=CASE WHEN audio_text IS NULL THEN 'none' ELSE 'pending' END,
      lease_token=NULL,lease_until=NULL,next_attempt_at=now(),updated_at=now(),error_code=NULL
      WHERE id=$1 AND lease_token=$2 AND state='sending'`,[c.id,c.lease_token,externalId]);
  }

  async textFailed(c:Claim,kind:"retryable"|"permanent"|"uncertain",code:string):Promise<void>{
    const again=kind==="retryable"&&c.send_attempts<SEND_LIMIT;
    await this.ds.query(`UPDATE whatsapp_inbox SET state=$3,error_code=$4,
      lease_token=NULL,lease_until=NULL,next_attempt_at=now()+($5*interval '1 second'),updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND state='sending'`,[c.id,c.lease_token,
        again?"ready":kind==="uncertain"?"uncertain":"failed",code,again?Math.min(300,2**c.send_attempts*5):0]);
  }
  async audioFinished(c:Claim,status:"sent"|"failed"|"uncertain",externalId?:string):Promise<void>{
    await this.ds.query(`UPDATE whatsapp_inbox SET audio_state=$3,outbound_audio_wamid=$4,
      error_code=$5,lease_token=NULL,lease_until=NULL,updated_at=now()
      WHERE id=$1 AND lease_token=$2 AND state='sent' AND audio_state='sending'`,
      [c.id,c.lease_token,status,externalId??null,status==="sent"?null:"AUDIO_DELIVERY_"+status.toUpperCase()]);
  }
}
