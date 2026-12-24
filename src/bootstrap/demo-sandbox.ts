import {DataSource,EntityManager} from "typeorm";
import {env} from "../config/env.js";
export const DEMO_TENANT_ID="4ae5c126-5734-4a85-9038-6fd891b8976d";
const slug="barberia-demo-sandbox";
export function assertDemoEnvironment(source:NodeJS.ProcessEnv=process.env){
 if(source.TWILIO_SANDBOX_DEMO_ONLY!=="true"||source.NODE_ENV==="production"||source.WHATSAPP_ENABLED==="true")throw new Error("Entorno demo aislado requerido; Meta y producción no admitidos.");
 if(source.TWILIO_SANDBOX_ENABLED==="true"&&source.TWILIO_SANDBOX_TENANT_ID!==DEMO_TENANT_ID)throw new Error("El Sandbox demo debe usar el tenant ficticio fijo.");
 try{const url=new URL(source.DATABASE_URL??"");const name=decodeURIComponent(url.pathname.slice(1));
  if(!["postgres:","postgresql:"].includes(url.protocol)||!/^turnos_sandbox_demo(?:_[a-z0-9]+)*$/.test(name))throw new Error();
  return name;
 }catch{throw new Error("La demo exige una BD PostgreSQL nueva y dedicada llamada turnos_sandbox_demo (o sufijo _alfanumerico).");}
}
async function checkExisting(tx:EntityManager){
 const tenants=await tx.query("SELECT id,slug FROM tenants FOR UPDATE");
 if(tenants.some((t:{id:string;slug:string})=>t.id!==DEMO_TENANT_ID||t.slug!==slug))throw new Error("La BD contiene negocios no pertenecientes a esta demo. Abortado sin modificar datos.");
 return tenants.length>0;
}
export async function prepareDemo(ds:DataSource,source:NodeJS.ProcessEnv=process.env){
 const expected=assertDemoEnvironment(source);
 if(env.nodeEnv==="production")throw new Error("Demo no permitida en producción.");
 const [{name}]=await ds.query("SELECT current_database() AS name");if(name!==expected)throw new Error("La base conectada no coincide con la BD demo explícita.");
 const [{present}]=await ds.query("SELECT to_regclass('public.tenants') IS NOT NULL AS present");
 if(present)await ds.transaction(checkExisting);
 await ds.runMigrations();
 await ds.transaction(async tx=>{
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('turnos-sandbox-demo-seed'))");
  if(await checkExisting(tx))return;
  await tx.query("INSERT INTO tenants(id,name,slug,timezone,status,max_daily_appointments,minimum_booking_notice_hours,appointment_interval_minutes) VALUES($1,'Barbería Demo (ficticia)',$2,'America/Argentina/Buenos_Aires','published',30,0,15)",[DEMO_TENANT_ID,slug]);
  const services=await tx.query("INSERT INTO services(tenant_id,name,description,duration) VALUES ($1,'Corte de cabello','Servicio ficticio de prueba',30),($1,'Barba','Servicio ficticio de prueba',15),($1,'Corte y barba','Servicio ficticio de prueba',45) RETURNING id",[DEMO_TENANT_ID]);
  const professionals=await tx.query("INSERT INTO employees(tenant_id,name) VALUES($1,'Profesional Demo A'),($1,'Profesional Demo B') RETURNING id",[DEMO_TENANT_ID]);
  for(const p of professionals)for(const s of services)await tx.query("INSERT INTO professional_services(tenant_id,professional_id,service_id) VALUES($1,$2,$3)",[DEMO_TENANT_ID,p.id,s.id]);
  for(let day=0;day<7;day++)await tx.query("INSERT INTO business_hours(tenant_id,day_of_week,start_time,end_time) VALUES($1,$2,'09:00','18:00')",[DEMO_TENANT_ID,day]);
 });
}
