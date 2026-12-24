import {randomUUID} from "node:crypto";
import {DataSource} from "typeorm";
import {AppDataSource} from "../../database/data-source.js";
export interface SandboxEvent{id:string;tenantId:string;accountSid:string;sid:string;sender:string;recipient:string;kind:"text"|"audio"|"unsupported";text?:string;mediaPath?:string;}
export interface SandboxClaim{id:string;tenant_id:string;account_sid:string;message_sid:string;sender:string;recipient:string;kind:SandboxEvent["kind"];input_text:string|null;media_path:string|null;transcript:string|null;state:string;response_text:string|null;proposal_code:string|null;created_at:Date;lease:string;stage:"process"|"send";attempts:number;sends:number;}
export class TwilioSandboxStore{
 constructor(private readonly ds:DataSource=AppDataSource){}
 async enqueue(e:SandboxEvent){await this.ds.query(`INSERT INTO twilio_sandbox_inbox(id,tenant_id,account_sid,message_sid,sender,recipient,kind,input_text,media_path)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(account_sid,message_sid) DO NOTHING`,[e.id,e.tenantId,e.accountSid,e.sid,e.sender,e.recipient,e.kind,e.text??null,e.mediaPath??null]);}
 async claim():Promise<SandboxClaim|undefined>{return this.ds.transaction(async tx=>{
  await tx.query(`UPDATE twilio_sandbox_inbox SET state='uncertain',lease=NULL,lease_until=NULL,error_code='SEND_UNCERTAIN' WHERE state='sending' AND lease_until<=now()`);
  await tx.query(`UPDATE twilio_sandbox_inbox SET state='failed',lease=NULL,lease_until=NULL,error_code='PROCESS_LIMIT' WHERE state='processing' AND lease_until<=now() AND attempts>=5`);
  const [q]=await tx.query(`SELECT q.* FROM twilio_sandbox_inbox q WHERE q.next_attempt_at<=now() AND
   ((q.state='pending' AND q.attempts<5) OR (q.state='processing' AND q.lease_until<=now() AND q.attempts<5) OR (q.state='ready' AND q.sends<5))
   AND NOT EXISTS(SELECT 1 FROM twilio_sandbox_inbox p WHERE p.tenant_id=q.tenant_id AND p.account_sid=q.account_sid AND p.sender=q.sender AND p.recipient=q.recipient AND p.seq<q.seq AND p.state IN ('pending','processing','ready','sending'))
   ORDER BY q.seq LIMIT 1 FOR UPDATE SKIP LOCKED`);
  if(!q)return undefined;
  const stage=q.state==="ready"?"send":"process",lease=randomUUID();
  await tx.query(`UPDATE twilio_sandbox_inbox SET state=$2::varchar,lease=$3,lease_until=now()+interval '180 seconds',attempts=attempts+CASE WHEN $2::varchar='processing' THEN 1 ELSE 0 END,sends=sends+CASE WHEN $2::varchar='sending' THEN 1 ELSE 0 END WHERE id=$1`,[q.id,stage==="send"?"sending":"processing",lease]);
  return {...q,stage,lease,attempts:q.attempts+(stage==="process"?1:0),sends:q.sends+(stage==="send"?1:0)};
 });}
 async previousCode(c:SandboxClaim):Promise<string|undefined>{const [p]=await this.ds.query(`SELECT CASE WHEN state='sent' AND outbound_sid IS NOT NULL THEN proposal_code ELSE NULL END AS code FROM twilio_sandbox_inbox WHERE tenant_id=$1 AND account_sid=$2 AND sender=$3 AND recipient=$4 AND seq<(SELECT seq FROM twilio_sandbox_inbox WHERE id=$5) ORDER BY seq DESC LIMIT 1`,[c.tenant_id,c.account_sid,c.sender,c.recipient,c.id]);return p?.code??undefined;}
 async transcript(c:SandboxClaim,text:string){const [rows]=await this.ds.query(`UPDATE twilio_sandbox_inbox SET transcript=$3 WHERE id=$1 AND lease=$2 AND state='processing' AND lease_until>now() RETURNING id`,[c.id,c.lease,text]);return rows.length===1;}
 async ready(c:SandboxClaim,text:string,code?:string){await this.ds.query(`UPDATE twilio_sandbox_inbox SET state='ready',response_text=$3,proposal_code=$4,lease=NULL,lease_until=NULL,next_attempt_at=now() WHERE id=$1 AND lease=$2 AND state='processing'`,[c.id,c.lease,text,code??null]);}
 async sent(c:SandboxClaim,sid:string){await this.ds.query(`UPDATE twilio_sandbox_inbox SET state='sent',outbound_sid=$3,lease=NULL,lease_until=NULL,error_code=NULL WHERE id=$1 AND lease=$2 AND state='sending'`,[c.id,c.lease,sid]);}
 async fail(c:SandboxClaim,kind:"retry"|"permanent"|"uncertain",code:string){const retry=kind==="retry"&&(c.stage==="process"?c.attempts:c.sends)<5;await this.ds.query(`UPDATE twilio_sandbox_inbox SET state=$3,error_code=$4,lease=NULL,lease_until=NULL,next_attempt_at=now()+interval '10 seconds' WHERE id=$1 AND lease=$2 AND state=$5`,[c.id,c.lease,retry?(c.stage==="process"?"pending":"ready"):kind==="uncertain"?"uncertain":"failed",code,c.stage==="process"?"processing":"sending"]);}
}
