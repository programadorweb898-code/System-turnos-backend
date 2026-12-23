import { randomUUID } from "node:crypto";
import { AppDataSource } from "../../database/data-source.js";
import { AppointmentManagementRepository } from "../appointments/appointment.management.repository.js";
import { ReceptionistAction, ReceptionistBookingService, ReceptionistCustomerContext } from "./receptionist.booking.service.js";

describe("Herramientas de reserva del recepcionista (PostgreSQL)",()=>{
  const ids:string[]=[];
  const backend=new ReceptionistBookingService();
  let trigger:string|undefined;
  const day="2099-10-01";
  const time=(hh:string)=>day+"T"+hh+":00.000Z";
  const context=(id:string, key="cliente-A",channel:"simulator"|"whatsapp"="simulator"):ReceptionistCustomerContext=>({
    tenantId:id,channel,customerKey:key,phone:"+5491100000000"
  });
  async function fixture(status="published"){
    const tenantId=randomUUID(),serviceId=randomUUID(),professionalId=randomUUID();
    ids.push(tenantId);
    await AppDataSource.transaction(async tx=>{
      await tx.query("INSERT INTO tenants(id,name,slug,timezone,status,max_daily_appointments) VALUES($1,'Barbería simulada',$2,'UTC',$3,30)",[tenantId,"reception-"+tenantId,status]);
      await tx.query("INSERT INTO services(id,tenant_id,name,duration) VALUES($1,$2,'Corte',30)",[serviceId,tenantId]);
      await tx.query("INSERT INTO employees(id,tenant_id,name) VALUES($1,$2,'Profesional')",[professionalId,tenantId]);
      await tx.query("INSERT INTO professional_services(tenant_id,professional_id,service_id) VALUES($1,$2,$3)",[tenantId,professionalId,serviceId]);
      for(let i=0;i<7;i++)await tx.query("INSERT INTO business_hours(tenant_id,day_of_week,start_time,end_time) VALUES($1,$2,'09:00','17:00')",[tenantId,i]);
      await tx.query("UPDATE tenants SET onboarding_profile=$2::jsonb WHERE id=$1",[tenantId,JSON.stringify({servicePrices:[{serviceId,price:"ARS 5000"}]})]);
    });
    return {tenantId,serviceId,professionalId,a:context(tenantId),b:context(tenantId,"cliente-B")};
  }
  const booking=(f:{serviceId:string;professionalId:string},at:string,name="Cliente ficticio"):ReceptionistAction=>({
    kind:"book",serviceId:f.serviceId,professionalId:f.professionalId,startAt:time(at),customerName:name
  });
  async function count(table:"appointments"|"receptionist_appointment_owners"|"receptionist_operations",id:string){
    const [{n}]=await AppDataSource.query("SELECT COUNT(*)::int AS n FROM "+table+" WHERE tenant_id=$1",[id]);
    return n;
  }

  beforeAll(async()=>{
    AppDataSource.setOptions({migrations:[]});
    await AppDataSource.initialize();
  });
  afterAll(async()=>{
    if(!AppDataSource.isInitialized)return;
    if(trigger){
      await AppDataSource.query("DROP TRIGGER IF EXISTS "+trigger+" ON receptionist_operations");
      await AppDataSource.query("DROP FUNCTION IF EXISTS "+trigger+"()");
    }
    for(const table of ["receptionist_operations","receptionist_appointment_owners","appointment_changes","appointments",
      "blocked_times","professional_services","business_hours","services","employees","tenants"]){
      await AppDataSource.query("DELETE FROM "+table+" WHERE "+(table==="tenants"?"id":"tenant_id")+"=ANY($1::uuid[])",[ids]);
    }
    await AppDataSource.destroy();
  });

  it("devuelve sólo información del negocio publicado, servicios activos y disponibilidad real",async()=>{
    const f=await fixture(), other=await fixture(), draft=await fixture("draft");
    expect(await backend.getBusiness(f.a)).toEqual({name:"Barbería simulada",timezone:"UTC"});
    expect(await backend.listServices(f.a)).toEqual([{id:f.serviceId,name:"Corte",duration:30,price:"ARS 5000"}]);
    const slots=await backend.getAvailability(f.a,{serviceId:f.serviceId,date:day});
    expect(slots[0]).toEqual({startAt:time("09:00"),endAt:time("09:30"),professionals:[{id:f.professionalId,name:"Profesional"}]});
    await expect(backend.getAvailability(f.a,{serviceId:other.serviceId,date:day})).rejects.toMatchObject({status:409,code:"APPOINTMENT_UNAVAILABLE"});
    await expect(backend.getBusiness(draft.a)).rejects.toMatchObject({status:404});
    await expect(backend.listServices(draft.a)).rejects.toMatchObject({status:404});
    await expect(backend.execute(draft.a,booking(draft,"09:00"),randomUUID())).rejects.toMatchObject({status:404});
    await expect(backend.execute(f.a,{...booking(f,"09:00"),tenantId:other.tenantId} as unknown as ReceptionistAction,randomUUID())).rejects.toMatchObject({status:400});
  });

  it("crea un solo turno y ledger bajo reintentos concurrentes; operación misma clave con datos distintos falla",async()=>{
    const f=await fixture(), op=randomUUID(), request=booking(f,"09:00");
    const [a,b]=await Promise.all([backend.execute(f.a,request,op),backend.execute(f.a,request,op)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({status:"CONFIRMED",customerName:"Cliente ficticio",startAt:time("09:00")});
    expect(await count("appointments",f.tenantId)).toBe(1);
    expect(await count("receptionist_appointment_owners",f.tenantId)).toBe(1);
    expect(await count("receptionist_operations",f.tenantId)).toBe(1);
    await expect(backend.execute(f.a,booking(f,"09:30"),op)).rejects.toMatchObject({status:409,code:"OPERATION_CONFLICT"});
    const [operation]=await AppDataSource.query("SELECT action,channel,customer_key,appointment_id FROM receptionist_operations WHERE tenant_id=$1",[f.tenantId]);
    expect(operation).toEqual({action:"book",channel:"simulator",customer_key:"cliente-A",appointment_id:a.id});
    expect((await backend.getAvailability(f.a,{serviceId:f.serviceId,date:day})).some(x=>x.startAt===time("09:00"))).toBe(false);
  });

  it("no duplica turnos incompatibles y jamás adopta un turno legado por teléfono coincidente",async()=>{
    const f=await fixture(), other=await fixture();
    const results=await Promise.allSettled([
      backend.execute(f.a,booking(f,"10:00"),randomUUID()),backend.execute(f.b,booking(f,"10:00"),randomUUID())
    ]);
    const succeeded=results.flatMap((x,i)=>x.status==="fulfilled"?[{value:x.value,actor:i===0?f.a:f.b}]:[]);
    expect(succeeded).toHaveLength(1);
    expect(results.filter(x=>x.status==="rejected")).toHaveLength(1);
    const {value,actor}=succeeded[0];
    const legacy=randomUUID();
    await AppDataSource.query(`INSERT INTO appointments(id,tenant_id,customer_name,customer_phone,service_id,professional_id,start_at,end_at,status)
      VALUES($1,$2,'Cliente legado',$3,$4,$5,$6,$7,'CONFIRMED')`,[legacy,f.tenantId,actor.phone,f.serviceId,f.professionalId,time("15:00"),time("15:30")]);
    expect((await backend.listMyAppointments(actor)).map(x=>x.id)).toEqual([value.id]);
    const intruders=[context(f.tenantId,"otro-key"),context(f.tenantId,actor.customerKey,"whatsapp"),context(other.tenantId,actor.customerKey)];
    for(const intruder of intruders){
      expect(await backend.listMyAppointments(intruder)).toEqual([]);
      await expect(backend.execute(intruder,{kind:"cancel",appointmentId:value.id},randomUUID())).rejects.toMatchObject({status:404,code:"NOT_FOUND"});
      await expect(backend.execute(intruder,{kind:"reschedule",appointmentId:value.id,startAt:time("11:00")},randomUUID())).rejects.toMatchObject({status:404,code:"NOT_FOUND"});
    }
    await expect(backend.execute(actor,{kind:"cancel",appointmentId:legacy},randomUUID())).rejects.toMatchObject({status:404});
    expect(await count("receptionist_appointment_owners",f.tenantId)).toBe(1);
  });

  it("reprograma y cancela sólo turno propio; conflicto conserva original, audita canal sin fingir admin",async()=>{
    const f=await fixture();
    const appointment=await backend.execute(f.a,booking(f,"11:00"),randomUUID());
    await backend.execute(f.b,booking(f,"12:00"),randomUUID());
    await expect(backend.execute(f.a,{kind:"reschedule",appointmentId:appointment.id,startAt:time("12:00")},randomUUID())).rejects.toMatchObject({status:409});
    expect(await backend.listMyAppointments(f.a)).toEqual([appointment]);
    expect(await AppDataSource.query("SELECT id FROM appointment_changes WHERE appointment_id=$1",[appointment.id])).toHaveLength(0);
    const operationId=randomUUID(),action:ReceptionistAction={kind:"reschedule",appointmentId:appointment.id,startAt:time("13:00")};
    const moved=await backend.execute(f.a,action,operationId);
    expect(moved).toMatchObject({id:appointment.id,startAt:time("13:00"),endAt:time("13:30"),professionalId:f.professionalId});
    expect(await backend.execute(f.a,action,operationId)).toEqual(moved);
    const cancelId=randomUUID();
    const cancels=await Promise.all([
      backend.execute(f.a,{kind:"cancel",appointmentId:appointment.id},cancelId),
      backend.execute(f.a,{kind:"cancel",appointmentId:appointment.id},cancelId)
    ]);
    expect(cancels[0]).toEqual(cancels[1]);
    expect(cancels[0].status).toBe("CANCELLED");
    const history=await AppDataSource.query("SELECT actor_user_id,actor_channel,actor_customer_key,action FROM appointment_changes WHERE appointment_id=$1 ORDER BY created_at",[appointment.id]);
    expect(history).toEqual([
      {actor_user_id:null,actor_channel:"simulator",actor_customer_key:"cliente-A",action:"RESCHEDULED"},
      {actor_user_id:null,actor_channel:"simulator",actor_customer_key:"cliente-A",action:"CANCELLED"}
    ]);
    // Administración tradicional conserva su actor y no se confunde con clientes.
    const [other]=await backend.listMyAppointments(f.b);
    const adminId=randomUUID();
    await new AppointmentManagementRepository().cancel(f.tenantId,other.id,adminId,null);
    const [adminAudit]=await AppDataSource.query("SELECT actor_user_id,actor_channel,actor_customer_key FROM appointment_changes WHERE appointment_id=$1",[other.id]);
    expect(adminAudit).toEqual({actor_user_id:adminId,actor_channel:null,actor_customer_key:null});
  });

  it("si falla el ledger después del insert de reserva revierte reserva e identidad y permite reintentar",async()=>{
    const f=await fixture();
    trigger="recep_fail_"+randomUUID().replace(/-/g,"");
    await AppDataSource.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.tenant_id='${f.tenantId}'::uuid THEN RAISE EXCEPTION 'fallo QA'; END IF; RETURN NEW; END; $$`);
    await AppDataSource.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON receptionist_operations FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    const op=randomUUID();
    await expect(backend.execute(f.a,booking(f,"09:00"),op)).rejects.toMatchObject({status:503,code:"BOOKING_UNAVAILABLE"});
    for(const table of ["appointments","receptionist_appointment_owners","receptionist_operations"] as const){
      expect(await count(table,f.tenantId)).toBe(0);
    }
    await AppDataSource.query("DROP TRIGGER "+trigger+" ON receptionist_operations");
    await AppDataSource.query("DROP FUNCTION "+trigger+"()");
    trigger=undefined;
    expect((await backend.execute(f.a,booking(f,"09:00"),op)).status).toBe("CONFIRMED");
  });

  it("permite gestionar la cancelación propia si negocio despublicado, pero no reservar o reprogramar",async()=>{
    const f=await fixture(),appointment=await backend.execute(f.a,booking(f,"09:00"),randomUUID());
    await AppDataSource.query("UPDATE tenants SET status='unpublished' WHERE id=$1",[f.tenantId]);
    expect(await backend.listMyAppointments(f.a)).toEqual([appointment]);
    await expect(backend.execute(f.a,booking(f,"10:00"),randomUUID())).rejects.toMatchObject({status:404});
    await expect(backend.execute(f.a,{kind:"reschedule",appointmentId:appointment.id,startAt:time("10:00")},randomUUID())).rejects.toMatchObject({status:409});
    expect((await backend.execute(f.a,{kind:"cancel",appointmentId:appointment.id},randomUUID())).status).toBe("CANCELLED");
  });
});
