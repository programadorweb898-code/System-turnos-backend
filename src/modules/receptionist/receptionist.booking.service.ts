import { createHash } from "node:crypto";
import { DataSource, EntityManager } from "typeorm";
import { z, ZodError } from "zod";
import { AppDataSource } from "../../database/data-source.js";
import { Appointment, AppointmentStatus } from "../../database/entities/appointment.entity.js";
import { Tenant } from "../../database/entities/tenant.entity.js";
import { Service } from "../../database/entities/service.entity.js";
import { AppointmentService, AppointmentConflictError, AppointmentUnavailableError } from "../appointments/appointment.service.js";
import { AppointmentRepository } from "../appointments/appointment.repository.js";
import {
  AppointmentManagementRepository, ManagedAppointmentNotFoundError,
  ManagedAppointmentStateError, ManagedAppointmentUnavailableError
} from "../appointments/appointment.management.repository.js";
import { AvailabilityService, AvailabilityUnavailableError } from "../availability/availability.service.js";
import { AvailabilityRepository } from "../availability/availability.repository.js";

// Identidad entregada sólo por el adaptador confiable (simulador autenticado
// o canal oficial verificado en etapas posteriores). Nunca deriva del texto.
export interface ReceptionistCustomerContext {
  tenantId: string;
  channel: "simulator" | "whatsapp";
  customerKey: string;
  phone: string;
}
export type ReceptionistAction =
  | { kind:"book"; serviceId:string; professionalId?:string; startAt:string; customerName:string }
  | { kind:"cancel"; appointmentId:string }
  | { kind:"reschedule"; appointmentId:string; startAt:string; professionalId?:string };
export interface ReceptionistAppointmentView {
  id:string;
  serviceId:string;
  professionalId:string;
  startAt:string;
  endAt:string;
  status:AppointmentStatus;
  customerName:string;
}

type ErrorCode = "INVALID_REQUEST" | "NOT_FOUND" | "APPOINTMENT_CONFLICT" |
  "APPOINTMENT_UNAVAILABLE" | "APPOINTMENT_STATE" | "OPERATION_CONFLICT" | "BOOKING_UNAVAILABLE";
export class ReceptionistBookingError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503, readonly code: ErrorCode, message: string) {
    super(message);
  }
}
const uuid = z.string().uuid().transform(s => s.toLowerCase());
const text = (max:number) => z.string().trim().min(1).max(max);
const instant = z.string().datetime({offset:true}).transform(s => new Date(s).toISOString());
const contextSchema = z.strictObject({
  tenantId:uuid, channel:z.enum(["simulator","whatsapp"]), customerKey:text(200), phone:text(40)
});
const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({kind:z.literal("book"), serviceId:uuid, professionalId:uuid.optional(), startAt:instant, customerName:text(120)}),
  z.strictObject({kind:z.literal("cancel"), appointmentId:uuid}),
  z.strictObject({kind:z.literal("reschedule"), appointmentId:uuid, startAt:instant, professionalId:uuid.optional()})
]);
const availabilitySchema = z.strictObject({
  serviceId:uuid, professionalId:uuid.optional(), date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
});
const notFound = () => new ReceptionistBookingError(404,"NOT_FOUND","El turno o negocio no está disponible.");
const unavailable = () => new ReceptionistBookingError(409,"APPOINTMENT_UNAVAILABLE","El horario, servicio o profesional no está disponible.");
function toSafeError(error:unknown): ReceptionistBookingError {
  if (error instanceof ReceptionistBookingError) return error;
  if (error instanceof ZodError) return new ReceptionistBookingError(400,"INVALID_REQUEST","Los datos del turno no son válidos.");
  if (error instanceof ManagedAppointmentNotFoundError) return notFound();
  if (error instanceof AppointmentConflictError) {
    return new ReceptionistBookingError(409,"APPOINTMENT_CONFLICT","El horario seleccionado ya no está disponible.");
  }
  if (error instanceof ManagedAppointmentStateError) {
    return new ReceptionistBookingError(409,"APPOINTMENT_STATE","El turno ya no admite cambios.");
  }
  if (error instanceof AppointmentUnavailableError || error instanceof AvailabilityUnavailableError ||
    error instanceof ManagedAppointmentUnavailableError) return unavailable();
  // QueryFailedError puede contener nombre/teléfono, claves y parámetros.
  // Nunca devolverlo o enviarlo al logger de una capa superior.
  return new ReceptionistBookingError(503,"BOOKING_UNAVAILABLE","No se pudo procesar la consulta de turnos.");
}
function appointmentView(appointment:Appointment):ReceptionistAppointmentView {
  return {
    id:appointment.id, serviceId:appointment.serviceId, professionalId:appointment.professionalId,
    startAt:appointment.startAt.toISOString(), endAt:appointment.endAt.toISOString(),
    status:appointment.status, customerName:appointment.customerName
  };
}
function fingerprint(ctx:ReceptionistCustomerContext, action:ReceptionistAction) {
  // Zod normaliza nombres, UUIDs e instantes y proporciona orden estable de campos.
  return createHash("sha256").update(JSON.stringify({phone:ctx.phone,action})).digest("hex");
}

export class ReceptionistBookingService {
  constructor(private readonly dataSource:DataSource = AppDataSource) {}

  private async published(ctx:ReceptionistCustomerContext, manager=this.dataSource.manager) {
    const tenant = await manager.getRepository(Tenant).findOneBy({id:ctx.tenantId,status:"published"});
    if (!tenant) throw notFound();
    return tenant;
  }

  async getBusiness(raw:ReceptionistCustomerContext):Promise<{name:string;timezone:string}> {
    try {
      const ctx=contextSchema.parse(raw);
      const t=await this.published(ctx);
      return {name:t.name,timezone:t.timezone};
    } catch(error){throw toSafeError(error);}
  }

  async listServices(raw:ReceptionistCustomerContext):Promise<{id:string;name:string;duration:number;price?:string}[]> {
    try {
      const ctx=contextSchema.parse(raw);
      const t=await this.published(ctx);
      const services=await this.dataSource.getRepository(Service).find({
        where:{tenantId:t.id,status:"active"},order:{name:"ASC",id:"ASC"}
      });
      const prices=new Map<string,string>();
      const metadata=t.onboardingProfile?.servicePrices;
      if(Array.isArray(metadata)) {
        for(const p of metadata) {
          if(p && typeof p.serviceId==="string" && typeof p.price==="string" && p.price.length<=80) prices.set(p.serviceId,p.price);
        }
      }
      return services.map(s=>({id:s.id,name:s.name,duration:s.duration,...(prices.has(s.id)?{price:prices.get(s.id)!}:{})}));
    } catch(error){throw toSafeError(error);}
  }

  async getAvailability(raw:ReceptionistCustomerContext, input:{serviceId:string;date:string;professionalId?:string}) {
    try {
      const ctx=contextSchema.parse(raw);
      const request=availabilitySchema.parse(input);
      const slots=await new AvailabilityService(new AvailabilityRepository(this.dataSource)).getAvailability({
        tenantId:ctx.tenantId,...request
      });
      return slots.map(s=>({startAt:s.startAt.toISOString(),endAt:s.endAt.toISOString(),professionals:s.professionals}));
    } catch(error){throw toSafeError(error);}
  }

  async listMyAppointments(raw:ReceptionistCustomerContext):Promise<ReceptionistAppointmentView[]> {
    try {
      const ctx=contextSchema.parse(raw);
      const appointments=await this.dataSource.getRepository(Appointment).createQueryBuilder("appointment")
        .where(`appointment.tenant_id=:tenantId AND EXISTS (
          SELECT 1 FROM receptionist_appointment_owners owner
          WHERE owner.appointment_id=appointment.id AND owner.tenant_id=appointment.tenant_id
            AND owner.channel=:channel AND owner.customer_key=:customerKey
        )`,{tenantId:ctx.tenantId,channel:ctx.channel,customerKey:ctx.customerKey})
        .orderBy("appointment.startAt","DESC").addOrderBy("appointment.id","ASC").limit(100).getMany();
      return appointments.map(appointmentView);
    } catch(error){throw toSafeError(error);}
  }

  async execute(raw:ReceptionistCustomerContext, requested:ReceptionistAction, operationId:string):Promise<ReceptionistAppointmentView> {
    try {
      const ctx=contextSchema.parse(raw);
      const action=actionSchema.parse(requested);
      const id=uuid.parse(operationId);
      const hash=fingerprint(ctx,action);
      return await this.dataSource.transaction(async manager=>{
        // El mismo lock que reserva, bloqueo y reprogramación. El ledger,
        // autorización de identidad, operación y auditoría son atómicos.
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",["booking-and-blocked-time:"+ctx.tenantId]);
        const scope=[ctx.tenantId,ctx.channel,ctx.customerKey,id];
        const [operation]=await manager.query(
          `SELECT fingerprint,result FROM receptionist_operations WHERE tenant_id=$1 AND channel=$2 AND customer_key=$3 AND operation_id=$4`,scope
        );
        if(operation){
          if(operation.fingerprint!==hash) {
            throw new ReceptionistBookingError(409,"OPERATION_CONFLICT","La operación ya fue utilizada para otra solicitud.");
          }
          return operation.result as ReceptionistAppointmentView;
        }

        let appointment:Appointment;
        if(action.kind==="book") {
          await this.lockBookingResources(manager,ctx,action.serviceId,action.professionalId,false);
          appointment=await new AppointmentService(new AppointmentRepository(this.dataSource,manager)).create({
            tenantId:ctx.tenantId,customerName:action.customerName,customerPhone:ctx.phone,
            serviceId:action.serviceId,professionalId:action.professionalId,startAt:new Date(action.startAt)
          });
          await manager.query(
            "INSERT INTO receptionist_appointment_owners(appointment_id,tenant_id,channel,customer_key) VALUES($1,$2,$3,$4)",
            [appointment.id,ctx.tenantId,ctx.channel,ctx.customerKey]
          );
        } else {
          const owned=await this.requireOwnership(manager,ctx,action.appointmentId);
          if(action.kind==="reschedule") {
            await this.lockBookingResources(manager,ctx,owned.service_id,
              action.professionalId ?? owned.professional_id,true);
          }
          const repo=new AppointmentManagementRepository(this.dataSource,manager);
          const actor={channel:ctx.channel,customerKey:ctx.customerKey};
          appointment=action.kind==="cancel"
            ? await repo.cancel(ctx.tenantId,action.appointmentId,actor,null)
            : await repo.reschedule(ctx.tenantId,action.appointmentId,actor,new Date(action.startAt),action.professionalId);
        }
        const result=appointmentView(appointment);
        await manager.query(
          `INSERT INTO receptionist_operations(tenant_id,channel,customer_key,operation_id,fingerprint,action,appointment_id,result)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          [...scope,hash,action.kind,appointment.id,JSON.stringify(result)]
        );
        return result;
      });
    } catch(error){throw toSafeError(error);}
  }

  private async lockBookingResources(manager:EntityManager,ctx:ReceptionistCustomerContext,
    serviceId:string,professionalId:string|undefined,rescheduling:boolean) {
    // El lock de agenda serializa reservas, bloqueos y cambios de grilla.
    // FOR UPDATE sobre el negocio limita altas concurrentes por FK; las
    // filas de servicio/asignación/profesional se protegen ante cambios
    // manuales de duración, estado o asignación durante la operación.
    const tenant=await manager.getRepository(Tenant).findOne({
      where:{id:ctx.tenantId,status:"published"},lock:{mode:"pessimistic_write"}
    });
    if(!tenant)throw rescheduling?unavailable():notFound();
    const [service]=await manager.query(
      "SELECT id FROM services WHERE id=$1 AND tenant_id=$2 AND status='active' FOR SHARE",
      [serviceId,ctx.tenantId]
    );
    if(!service)throw unavailable();
    const candidates=await manager.query(
      `SELECT p.id FROM professional_services a JOIN employees p ON p.id=a.professional_id
      WHERE a.tenant_id=$1 AND a.service_id=$2 AND p.tenant_id=$1 AND p.status='active'
      AND ($3::uuid IS NULL OR p.id=$3::uuid) ORDER BY p.id FOR SHARE OF a,p`,
      [ctx.tenantId,serviceId,professionalId??null]
    );
    if(!candidates.length)throw unavailable();
  }

  private async requireOwnership(manager:EntityManager,ctx:ReceptionistCustomerContext,id:string):Promise<{service_id:string;professional_id:string}> {
    const [owner]=await manager.query(
      `SELECT a.service_id,a.professional_id FROM receptionist_appointment_owners o
      JOIN appointments a ON a.id=o.appointment_id AND a.tenant_id=o.tenant_id
      WHERE o.appointment_id=$1 AND o.tenant_id=$2 AND o.channel=$3 AND o.customer_key=$4`,
      [id,ctx.tenantId,ctx.channel,ctx.customerKey]
    );
    if(!owner)throw notFound();
    return owner;
  }
}
